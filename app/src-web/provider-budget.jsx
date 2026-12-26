import React, { useState } from 'react';

// A manual snapshot. Opening a chat must not trigger billable provider traffic
// or prompt for a network grant. Keep billing data out of messages and storage.
export function ProviderBudget({ client, locale, compact = false }) {
  const [snapshot, setSnapshot] = useState(null);
  const [busy, setBusy] = useState(false);
  const t = (en, zh) => (locale === 'en' ? en : zh);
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
      daily: t('daily', '每日'),
      weekly: t('weekly', '每週'),
      monthly: t('monthly', '每月'),
      yearly: t('yearly', '每年'),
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
        {period(b.interval)} {t('Limit', '上限')} {money(b.limit)} · {t('Remaining', '剩餘')}{' '}
        {money(b.remaining)}
        {b.spent != null && (
          <>
            {' '}
            · {t('Spent', '已用')} {money(b.spent)}
          </>
        )}
      </>,
    );
  return (
    <section
      className={compact ? 'provider-budget' : 'provider-budget settings-block'}
      aria-label={t('Provider budget', '供應商預算')}
    >
      <strong>
        {t('Provider budget', '供應商預算')} {provider}
      </strong>{' '}
      {gateway && (
        <div>
          {cap('LiteLLM · ' + t('Key budget', '金鑰預算'), gateway)}
          <small>
            {t('Last response', '上次回應')} {new Date(gateway.observed).toLocaleString(locale)}
          </small>
        </div>
      )}
      {!provider ? (
        !gateway && (
          <small>
            {t('No supported billing API for this profile.', '此連線尚無可用的帳務 API。')}
          </small>
        )
      ) : (
        <button type="button" disabled={busy} onClick={refresh}>
          {busy ? t('Loading…', '查詢中…') : t('Refresh budget', '更新預算')}
        </button>
      )}
      {current && (
        <div role="status">
          {!data?.key && !data?.balances ? (
            t(
              'Unavailable. Check network access and key permissions.',
              '查詢失敗，請檢查網路授權與金鑰權限。',
            )
          ) : (
            <>
              {data.key && (
                <>
                  {data.key.effective && cap(t('Effective budget', '生效預算'), data.key.effective)}
                  {data.key.limit != null && cap(t('Key budget', '金鑰預算'), data.key)}
                  {data.key.lifetime != null &&
                    row(t('Key lifetime spend', '金鑰累計支出'), money(data.key.lifetime))}
                  {data.account ? (
                    <>
                      {row(t('Account balance', '帳戶餘額'), money(data.account.remaining))}
                      {row(
                        t('Account credits / spent', '帳戶總購額／已用'),
                        money(data.account.purchased) + ' / ' + money(data.account.spent),
                      )}
                    </>
                  ) : (
                    <div>
                      {t(
                        'Account balance unavailable. Check account permissions.',
                        '無法取得帳戶餘額，請確認帳戶權限。',
                      )}
                    </div>
                  )}
                </>
              )}
              {data.balances?.map((b) => (
                <div key={b.currency}>
                  {t('Account balance', '帳戶餘額')} {money(b.remaining, b.currency)}
                </div>
              ))}
              <small>
                {t('Updated', '更新時間')} {current.at.toLocaleString(locale)}
              </small>
            </>
          )}
        </div>
      )}
    </section>
  );
}
