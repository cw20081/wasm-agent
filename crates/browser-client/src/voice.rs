// Only exported on the foreground AcpClient. No voice RPC exists on the
// agent/worker tool interface, and no host method exposes a secret getter.
#[wasm_bindgen]
impl AcpClient {
    #[wasm_bindgen(js_name = voiceSettings)]
    pub fn voice_settings(&self, lane: String) -> Result<String, JsValue> {
        Ok(self
            .ui_broker()?
            .voice_settings(&lane)
            .map_err(js_error)?
            .to_string())
    }

    #[wasm_bindgen(js_name = saveVoiceSettings)]
    pub fn save_voice_settings(
        &self,
        lane: String,
        config: String,
        secret: Option<String>,
        expected_key: String,
    ) -> Result<(), JsValue> {
        let secret = secret.map(zeroize::Zeroizing::new);
        let config = serde_json::from_str(&config)
            .map_err(|_| JsValue::from_str("Invalid speech provider configuration"))?;
        self.ui_broker()?
            .save_voice_settings(&lane, config, secret, &expected_key)
            .map_err(js_error)
    }

    #[wasm_bindgen(js_name = voiceRequest)]
    pub async fn voice_request(
        &self,
        lane: String,
        key: String,
        payload: JsValue,
        language: String,
        signal: web_sys::AbortSignal,
    ) -> Result<web_sys::Response, JsValue> {
        if signal.aborted() {
            return Err(js_error(BrokerError::Cancelled));
        }
        let url = self
            .ui_broker()?
            .voice_endpoint(&lane, &key)
            .map_err(js_error)?;
        broker::authorize_network_method(&url, "POST")
            .await
            .map_err(js_error)?;
        // Lock/route/source can change during an origin prompt. The fresh
        // broker checks the opaque key and signal before it decrypts+dispatches.
        let session = Rc::downgrade(&self.inner);
        let (route, edit) = (lane.clone(), key.clone());
        let still_current = Closure::<dyn Fn() -> bool>::new(move || {
            session.upgrade().is_some_and(|s| {
                !s.closed.get()
                    && !s.local.shutdown_started.get()
                    && s.local
                        .host
                        .broker()
                        .is_ok_and(|b| b.voice_endpoint(&route, &edit).is_ok())
            })
        });
        let pending = self
            .ui_broker()?
            .dispatch_voice(
                &lane,
                &key,
                &payload,
                &language,
                &signal,
                still_current.as_ref().unchecked_ref(),
            )
            .map_err(js_error)?;
        let response=wasm_bindgen_futures::JsFuture::from(pending).await
            .map_err(|_|JsValue::from_str("Speech request failed or was cancelled (check selected transport, permissions and network)"))?;
        if signal.aborted() {
            return Err(js_error(BrokerError::Cancelled));
        }
        response
            .dyn_into()
            .map_err(|_| JsValue::from_str("Invalid speech response"))
    }
}
