import React, { useState } from 'react';

// A manual snapshot. Opening a chat must not trigger billable provider traffic
// or prompt for a network grant. Keep billing data out of messages and storage.
export function ProviderBudget({ client, locale, compact = false }) {
  const [snapshot, setSnapshot] = useState(null);
  const [busy, setBusy] = useState(false);
  const t = key => globalThis.wasmAgentTranslate?.(key) ?? key;
  let provider, gateway;
  try {
    provider = client.budgetProvider();
    gateway = JSON.parse(client.lastKeyBudget() || 'null');
  } catch {
    return null;
  }
  if (!provider && !gateway && compact) return null;
  const refresh = async () => {
    setBusy(true);
    try {
      const data = JSON.parse(await client.providerBudget());
      setSnapshot({ client, data, at: new Date() });
    } catch {
      setSnapshot({ client, data: null });
    } finally {
      setBusy(false);
    }
  };
  const current = snapshot?.client === client ? snapshot : null;
  const data = current?.data;
  const money = (n, currency = 'USD') =>
    Number.isFinite(n)
      ? currency +
        ' ' +
        new Intl.NumberFormat(locale, {
          minimumFractionDigits: 2,
          maximumFractionDigits: 6,
        }).format(n)
      : '—';
  const period = (value) =>
    ({
      daily: t('ui.inline.daily.e0ee028a'),
      weekly: t('ui.inline.weekly.e87fd966'),
      monthly: t('ui.inline.monthly.5562eb20'),
      yearly: t('ui.inline.yearly.e9c2713c'),
    })[value];
  const row = (label, value) => (
    <div>
      <strong>{label}</strong> {value}
    </div>
  );
  const cap = (label, b) =>
    row(
      label,
      <>
        {b.scope && <span>({b.scope}) </span>}
        {period(b.interval)} {t('ui.inline.limit.15381001')} {money(b.limit)} · {t('ui.inline.remaining.dfabbaa1')}{' '}
        {money(b.remaining)}
        {b.spent != null && (
          <>
            {' '}
            · {t('ui.inline.spent.f0643815')} {money(b.spent)}
          </>
        )}
      </>,
    );
  return (
    <section
      className={compact ? 'provider-budget' : 'provider-budget settings-block'}
      aria-label={t('ui.inline.provider_budget.079835e6')}
    >
      <strong>
        {t('ui.inline.provider_budget.079835e6')} {provider}
      </strong>{' '}
      {gateway && (
        <div>
          {cap('LiteLLM · ' + t('ui.inline.key_budget.e4fc04e4'), gateway)}
          <small>
            {t('ui.inline.last_response.47a93f8c')} {new Date(gateway.observed).toLocaleString(locale)}
          </small>
        </div>
      )}
      {!provider ? (
        !gateway && (
          <small>
            {t('ui.inline.no_supported_billing_api_for_this_profil.f790b677')}
          </small>
        )
      ) : (
        <button type="button" disabled={busy} onClick={refresh}>
          {busy ? t('ui.inline.loading.46c28ef3') : t('ui.inline.refresh_budget.5009bd5d')}
        </button>
      )}
      {current && (
        <div role="status">
          {!data?.key && !data?.balances ? (
            t('ui.inline.unavailable_check_network_access_and_key.7cf2cfe1')
          ) : (
            <>
              {data.key && (
                <>
                  {data.key.effective && cap(t('ui.inline.effective_budget.214685e9'), data.key.effective)}
                  {data.key.limit != null && cap(t('ui.inline.key_budget.e4fc04e4'), data.key)}
                  {data.key.lifetime != null &&
                    row(t('ui.inline.key_lifetime_spend.08386f72'), money(data.key.lifetime))}
                  {data.account ? (
                    <>
                      {row(t('ui.inline.account_balance.59c3b627'), money(data.account.remaining))}
                      {row(
                        t('ui.inline.account_credits_spent.efc37ef9'),
                        money(data.account.purchased) + ' / ' + money(data.account.spent),
                      )}
                    </>
                  ) : (
                    <div>
                      {t('ui.inline.account_balance_unavailable_check_accoun.e6346096')}
                    </div>
                  )}
                </>
              )}
              {data.balances?.map((b) => (
                <div key={b.currency}>
                  {t('ui.inline.account_balance.59c3b627')} {money(b.remaining, b.currency)}
                </div>
              ))}
              <small>
                {t('ui.inline.updated.8e160d0b')} {current.at.toLocaleString(locale)}
              </small>
            </>
          )}
        </div>
      )}
    </section>
  );
}
