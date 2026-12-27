import React, { useEffect, useRef, useState } from 'react';
import { Button, NativeSelect, Text } from '@mantine/core';

const local = [
  ['Ollama', 'http://127.0.0.1:11434/v1'],
  ['LM Studio', 'http://127.0.0.1:1234/v1'],
  ['llama.cpp', 'http://127.0.0.1:8080/v1'],
  ['vLLM', 'http://127.0.0.1:8000/v1'],
];

export function privatePreset(bases, url = bases?.[0] || local[0][1]) {
  return {
    privateMode: true,
    kind: 'openai',
    url,
    model: '',
    auth: url.startsWith('https:'),
    secret: '',
    transport: 'direct',
    login: 'callback',
    cache: false,
    thinking: false,
    budget: '',
    context: '',
    catalog: '',
  };
}

export function InferenceServers({ p, bases, apply, tr }) {
  const choices = bases ? bases.map((base) => [base, base]) : local;
  const options = choices.map(([label, value]) => ({ label, value }));
  return (
    <>
      <Text size="sm">
        {tr('ui.docs.endpoint')} ·{' '}
        {tr(bases === null ? 'ui.docs.loopback' : bases.length ? 'ui.docs.managed' : 'ui.docs.none')}
      </Text>
      <NativeSelect
        id="inference-server"
        label={tr('ui.docs.preset')}
        value={choices.some(([, base]) => base === p.url) ? p.url : ''}
        data={bases ? options : [...options, { value: '', label: tr('ui.docs.gateway') }]}
        onChange={(e) => apply(privatePreset(bases, e.currentTarget.value))}
      />
    </>
  );
}

export function DiscoverModels({ p, apply, tr }) {
  const [models, setModels] = useState([]);
  const [loading, setLoading] = useState(false);
  const [warming, setWarming] = useState(false);
  const [failed, setFailed] = useState(false);
  const active = useRef(null);
  useEffect(() => {
    setModels([]);
    setLoading(false);
    setWarming(false);
    setFailed(false);
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [p.url, p.secret, p.auth]);
  const discover = async () => {
    const controller = new AbortController();
    active.current = controller;
    let timer = setTimeout(() => controller.abort(), 15000);
    setLoading(true);
    setFailed(false);
    setModels([]);
    try {
      const url = new URL(p.url.trim().replace(/\/+$/, '') + '/models');
      if (
        url.username ||
        url.password ||
        url.hash ||
        url.search ||
        !(
          url.protocol === 'https:' ||
          (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
        )
      )
        throw Error();
      const options = {
        signal: controller.signal,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        headers: p.auth && p.secret?.trim() ? { Authorization: 'Bearer ' + p.secret.trim() } : {},
      };
      const request = async () => {
        await globalThis.wasmAgentAuthorizeNetwork(url.href, 'GET');
        return fetch(url, options);
      };
      let response = await request();
      const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (loopback && response.status === 503) {
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), 90000);
        while (response.status === 503) {
          const body = await response.json();
          if (body?.error?.message !== 'Loading model' || active.current !== controller) throw Error();
          setWarming(true);
          await new Promise((resolve) => setTimeout(resolve, 2000));
          if (controller.signal.aborted) throw Error();
          response = await request();
        }
      }
      if (!response.ok) throw Error();
      const { data } = await response.json();
      if (!Array.isArray(data)) throw Error();
      const rows = [
        ...new Set(
          data
            .map((item) => item?.id)
            .filter((id) => typeof id === 'string' && /^[^\s\u0000-\u001f]{1,256}$/.test(id)),
        ),
      ];
      if (!rows.length) throw Error();
      if (active.current === controller) {
        setModels(rows);
        if (rows.length === 1) apply({ model: rows[0] });
      }
    } catch {
      if (active.current === controller) setFailed(true);
    } finally {
      clearTimeout(timer);
      if (active.current === controller) {
        setLoading(false);
        setWarming(false);
      }
    }
  };
  return (
    <>
      <Button
        type="button"
        id="inference-discover"
        disabled={!p.url || loading}
        loading={loading}
        onClick={discover}
      >
        {tr('ui.docs.discover')}
      </Button>
      {models.length > 0 && (
        <NativeSelect
          id="inference-models"
          label={tr('ui.docs.choose')}
          data={['', ...models]}
          value={models.includes(p.model) ? p.model : ''}
          onChange={(e) => apply({ model: e.currentTarget.value })}
        />
      )}
      <Text size="xs" role={failed ? 'alert' : 'status'}>
        {tr(warming ? 'ui.docs.warming' : failed ? 'ui.docs.lookup' : 'ui.docs.manual')}
      </Text>
    </>
  );
}
