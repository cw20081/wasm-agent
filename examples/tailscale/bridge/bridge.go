// Copyright (c) Tailscale Inc & contributors. SPDX-License-Identifier: BSD-3-Clause
// This file extends the upstream tsconnect WASM API; it is built in package main.
package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	_ "embed"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"syscall/js"
	"time"

	"tailscale.com/ipn"
)

//go:embed wasm_agent_roots.pem
var rootCertificates []byte

// setExitNode selects a tailnet node by its Tailscale IP address. An empty
// address clears the selection. The backend resolves the address to the node.
func (i *jsIPN) setExitNode(address string) js.Value {
	return makePromise(func() (any, error) {
		var ip netip.Addr
		var err error
		if address != "" {
			ip, err = netip.ParseAddr(address)
			if err != nil {
				return nil, fmt.Errorf("invalid exit node IP: %w", err)
			}
		}
		_, err = i.lb.EditPrefs(&ipn.MaskedPrefs{
			Prefs: ipn.Prefs{ExitNodeIP: ip}, ExitNodeIPSet: true,
		})
		if err != nil {
			return nil, err
		}
		return map[string]any{"exitNode": address}, nil
	})
}

func verifiedTLSConfig(host string) (*tls.Config, error) {
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(rootCertificates) {
		return nil, fmt.Errorf("empty or invalid CA bundle")
	}
	return &tls.Config{ServerName: host, RootCAs: roots, MinVersion: tls.VersionTLS12}, nil
}

// request is a binary-safe HTTP transport over the Tailscale netstack.
// The caller supplies headers as an array of [name, value] pairs. Redirects
// are returned to the caller so credentials cannot cross origins implicitly.
func (i *jsIPN) request(url string, options js.Value) js.Value {
	return makePromise(func() (any, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
		defer cancel()
		method := "GET"
		var body []byte
		if options.Type() == js.TypeObject && !options.IsNull() {
			if m := options.Get("method"); m.Type() == js.TypeString {
				method = m.String()
			}
			if b := options.Get("body"); !b.IsUndefined() && !b.IsNull() {
				view := js.Global().Get("Uint8Array").New(b)
				body = make([]byte, view.Length())
				js.CopyBytesToGo(body, view)
			}
		}
		req, err := http.NewRequestWithContext(ctx, method, url, bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		if req.URL.Scheme != "http" && req.URL.Scheme != "https" {
			return nil, fmt.Errorf("unsupported URL scheme")
		}
		if options.Type() == js.TypeObject && !options.IsNull() {
			headers := options.Get("headers")
			if !headers.IsUndefined() && !headers.IsNull() {
				for n := 0; n < headers.Length(); n++ {
					pair := headers.Index(n)
					req.Header.Add(pair.Index(0).String(), pair.Index(1).String())
				}
			}
		}
		tlsConfig, err := verifiedTLSConfig("")
		if err != nil {
			return nil, err
		}
		client := &http.Client{Transport: &http.Transport{DialContext: i.dialer.UserDial, TLSClientConfig: tlsConfig}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		defer client.CloseIdleConnections()
		resp, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		data, err := io.ReadAll(resp.Body)
		if err != nil {
			return nil, err
		}
		headers := make([]any, 0)
		for name, values := range resp.Header {
			for _, value := range values {
				headers = append(headers, []any{name, value})
			}
		}
		result := js.Global().Get("Object").New()
		result.Set("status", resp.StatusCode)
		result.Set("statusText", resp.Status)
		result.Set("headers", js.ValueOf(headers))
		out := js.Global().Get("Uint8Array").New(len(data))
		js.CopyBytesToJS(out, data)
		result.Set("body", out)
		return result, nil
	})
}

// requestStream returns response metadata and an incremental reader, so large
// downloads do not need to fit in one agent RPC message or an in-memory buffer.
func (i *jsIPN) requestStream(url string, options js.Value) js.Value {
	return makePromise(func() (any, error) {
		method := "GET"
		var body []byte
		if options.Type() == js.TypeObject && !options.IsNull() {
			if m := options.Get("method"); m.Type() == js.TypeString {
				method = m.String()
			}
			if b := options.Get("body"); !b.IsUndefined() && !b.IsNull() {
				view := js.Global().Get("Uint8Array").New(b)
				body = make([]byte, view.Length())
				js.CopyBytesToGo(body, view)
			}
		}
		req, err := http.NewRequest(method, url, bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		if req.URL.Scheme != "http" && req.URL.Scheme != "https" {
			return nil, fmt.Errorf("unsupported URL scheme")
		}
		if options.Type() == js.TypeObject && !options.IsNull() {
			headers := options.Get("headers")
			if !headers.IsUndefined() && !headers.IsNull() {
				for n := 0; n < headers.Length(); n++ {
					pair := headers.Index(n)
					req.Header.Add(pair.Index(0).String(), pair.Index(1).String())
				}
			}
		}
		tlsConfig, err := verifiedTLSConfig("")
		if err != nil {
			return nil, err
		}
		transport := &http.Transport{DialContext: i.dialer.UserDial, TLSClientConfig: tlsConfig, ResponseHeaderTimeout: 90 * time.Second}
		client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		resp, err := client.Do(req)
		if err != nil {
			transport.CloseIdleConnections()
			return nil, err
		}
		headers := make([]any, 0)
		for name, values := range resp.Header {
			for _, value := range values {
				headers = append(headers, []any{name, value})
			}
		}
		var readFn, closeFn js.Func
		readFn = js.FuncOf(func(_ js.Value, _ []js.Value) any {
			return makePromise(func() (any, error) {
				data := make([]byte, 65536)
				n, readErr := resp.Body.Read(data)
				if n == 0 && readErr == io.EOF {
					return nil, nil
				}
				if readErr != nil && readErr != io.EOF {
					return nil, readErr
				}
				out := js.Global().Get("Uint8Array").New(n)
				js.CopyBytesToJS(out, data[:n])
				return out, nil
			})
		})
		closeFn = js.FuncOf(func(_ js.Value, _ []js.Value) any {
			_ = resp.Body.Close()
			transport.CloseIdleConnections()
			readFn.Release()
			closeFn.Release()
			return nil
		})
		return map[string]any{"status": resp.StatusCode, "statusText": resp.Status, "headers": headers, "read": readFn, "close": closeFn}, nil
	})
}

// dialTCP exposes a raw TCP stream. TLS is intentionally not implied: callers
// must perform and verify TLS themselves before sending sensitive data.
func (i *jsIPN) dialTCP(address string, useTLS bool) js.Value {
	return makePromise(func() (any, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		conn, err := i.dialer.UserDial(ctx, "tcp", address)
		if err != nil {
			return nil, err
		}
		if useTLS {
			host, _, splitErr := net.SplitHostPort(address)
			if splitErr != nil {
				conn.Close()
				return nil, splitErr
			}
			tlsConfig, configErr := verifiedTLSConfig(host)
			if configErr != nil {
				conn.Close()
				return nil, configErr
			}
			secure := tls.Client(conn, tlsConfig)
			if err := secure.HandshakeContext(ctx); err != nil {
				conn.Close()
				return nil, err
			}
			conn = secure
		}
		var readFn, writeFn, closeFn js.Func
		readFn = js.FuncOf(func(_ js.Value, _ []js.Value) any {
			return makePromise(func() (any, error) {
				data := make([]byte, 65536)
				n, err := conn.Read(data)
				if n == 0 && err == io.EOF {
					return nil, nil
				}
				if err != nil && err != io.EOF {
					return nil, err
				}
				out := js.Global().Get("Uint8Array").New(n)
				js.CopyBytesToJS(out, data[:n])
				return out, nil
			})
		})
		writeFn = js.FuncOf(func(_ js.Value, args []js.Value) any {
			view := js.Global().Get("Uint8Array").New(args[0])
			data := make([]byte, view.Length())
			js.CopyBytesToGo(data, view)
			return makePromise(func() (any, error) { return conn.Write(data) })
		})
		closeFn = js.FuncOf(func(_ js.Value, _ []js.Value) any {
			_ = conn.Close()
			readFn.Release()
			writeFn.Release()
			closeFn.Release()
			return nil
		})
		return map[string]any{"read": readFn, "write": writeFn, "close": closeFn}, nil
	})
}
