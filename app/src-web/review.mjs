// Only recognize generated command envelopes. Never treat arbitrary JSON or
// assistant code blocks as commands, or parse a remote ACP server's title.
export function commandInfo(text, tr) {
  const recipe = /^\/recipe\s+("(?:[^"\\]|\\.)*"|\S+)(?:\s+([\s\S]+))?$/.exec(text);
  if (recipe) {
    try {
      const path = recipe[1].startsWith('"') ? JSON.parse(recipe[1]) : recipe[1];
      const values = JSON.parse(recipe[2] || '{}');
      if (!values || Array.isArray(values) || typeof values !== 'object') return null;
      return { name: path.split('/').pop(), kind: tr('ui.cap.recipe'), values };
    } catch {
      return null;
    }
  }
  const expanded = /^Recipe: ([^\n]+)\nSource: ([^\n]+)\n\n([\s\S]*?)\n\n([\s\S]*)$/.exec(text);
  if (expanded) return { name: expanded[1], kind: tr('ui.cap.recipe'), prompt: expanded[4] };
  const task = /^(?:# Loaded Skill: |\/skill )(document-qa|numeric-report|campaign-role)(?: \([^\n]*\))?\s/.exec(text);
  if (task) {
    const section = {'document-qa':'docs','numeric-report':'report','campaign-role':'team'}[task[1]];
    return { name: tr('ui.' + section + '.title'), kind: tr('ui.cap.skill') };
  }
  const skill = /^\/skill (\S+)\s+([\s\S]+)$/.exec(text);
  if (skill) return { name: skill[1], kind: tr('ui.cap.skill'), prompt: skill[2] };
  return null;
}

export function chatTitle(title) {
  const match = /^(?:Recipe: |\/recipe "?\.goose\/recipes\/)([^"\n]+)/.exec(title);
  return match ? match[1].replace(/\.(json|ya?ml)$/, '') : title;
}

// Older sessions store human-readable summaries. Match only the host's
// envelopes, keeping file contents, paths and user-provided text verbatim.
export function localAction(tool, title, tr) {
  const t = (key, args) => tr('ui.review.' + key, args);
  if (title === '網域授權已被撤銷，重新確認') return t('revoked');
  const prefixes = {
    read_file: ['讀取 ', 'read'],
    delete_file: ['刪除 ', 'delete'],
    list_dir: ['列出 ', 'list'],
    grep: ['搜尋', 'search'],
    delegate: ['建立子代理', 'delegate'],
    remember: ['Save a long-term memory: ', 'memory'],
    forget: ['Remove a long-term memory: ', 'forget'],
    goose_settings_write: ['Update Goose workspace settings: ', 'config'],
    goose_settings_mcp_write: ['Replace local HTTP MCP servers with ', 'replace'],
    browser_snapshot: ['讀取已綁定分頁', 'snapshot'],
  };
  const prefix = Object.hasOwn(prefixes, tool) && prefixes[tool];
  if (prefix && title.startsWith(prefix[0])) return t(prefix[1]) + ' ' + title.slice(prefix[0].length);
  if (tool === 'export_document')
    return title.replace(/^產生 (\S+) 文件 /, (_, format) => t('export') + ' · ' + format + ' ');
  if (tool === 'write_file' || tool === 'str_replace' || tool === 'run_javascript') {
    const [head, ...body] = title.split('\n');
    const line = head
      .replace(
        /^執行 JavaScript（(\d+) 位元組）——程式可呼叫 tools\.\*，每次呼叫仍走一般授權；程式碼預覽：$/,
        (_, n) => t('js', { size: t('size', { n }) }),
      )
      .replace(/^(寫入|修改)(指令檔)? /, (_, verb) => t(verb === '寫入' ? 'write' : 'change') + ' ')
      .replace(/——(?:新|此)內容之後會被當作 skill\/recipe 指令執行，請檢查：$/, '\n' + t('instruction'))
      .replace(/（(\d+) 位元組）(?=\n|$)/, (_, n) => ' · ' + t('size', { n }));
    return [line, ...body].join('\n');
  }
  if (tool === 'browser_open' || tool === 'browser_action') {
    return title
      .replace(/^個資｜/, t('personal') + ' · ')
      .replace(/^訂單或付款｜/, t('transaction') + ' · ')
      .replace(/^表單提交｜/, t('submission') + ' · ')
      .replace(/開啟新分頁｜/, t('open') + ' · ')
      .replace(
        /｜(點擊|送出|填寫|前往|捲動|返回上一頁)/,
        (_, v) =>
          ' · ' +
          t(
            {
              點擊: 'click',
              送出: 'submit',
              填寫: 'fill',
              前往: 'navigate',
              捲動: 'scroll',
              返回上一頁: 'back',
            }[v],
          ),
      )
      .replace(/｜在 (.+) 選擇 (.+)/, (_, target, value) => ' · ' + t('select', { target, value }))
      .replace(/（(\d+) 字元）$/, (_, n) => ' · ' + t('chars', { n }))
      .replace('｜目的地 ', '\n' + t('destination') + ' · ')
      .replace('\n過濾詞命中：需你審核確認，放行才執行，拒絕不執行。', '\n' + t('risk'));
  }
  return title;
}

// Present small flat datasets without guessing column meanings or losing rows.
// Complex output still uses the standard code renderer and copy control.
export function resultGrid(json) {
  if (json.length > 32768) return null;
  let value;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const fields = Array.isArray(value) ? [] : Object.entries(value);
  if (fields.length > 12) return null;
  const scalar = (v) => v === null || typeof v !== 'object';
  const nested = fields.filter(([, v]) => !scalar(v));
  if (nested.length > 1) return null;
  const [caption, rows] = Array.isArray(value) ? ['', value] : nested[0] || [];
  if (!Array.isArray(rows) || !rows.length || rows.length > 50) return null;
  const columns = Object.keys(rows[0] ?? {});
  if (!columns.length || columns.length > 10) return null;
  if (
    rows.some(
      (row) =>
        !row ||
        typeof row !== 'object' ||
        Array.isArray(row) ||
        Object.keys(row).length !== columns.length ||
        columns.some((key) => !Object.hasOwn(row, key) || !scalar(row[key])),
    )
  )
    return null;
  return { fields: fields.filter(([, v]) => scalar(v)), caption, rows, columns };
}

// Persisted transcript replies may predate localization or use the other
// language after the user switches locales.
export function workflowReply(text) {
  const success = /^(?:Recipe 執行完成：|流程配方執行完成：|Recipe finished: )([^\n]+)\n\n(?:結果[：:]|Result:)\n(```json\n[\s\S]+\n```)$/.exec(text);
  if (success) return { path: success[1], code: success[2] };
  const failure = /^(?:Recipe 執行失敗，沒有完成：|流程配方執行失敗，沒有完成：|Recipe failed and did not finish: )([^\n]+)\n\n(?:原因：|Reason: )([\s\S]+?)\n\n[^\n]+$/.exec(text);
  return failure ? { path: failure[1], error: failure[2] } : null;
}
