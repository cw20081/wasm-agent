const input = document.querySelector('#sql');
const run = document.querySelector('button');
const output = document.querySelector('#result');

// The manual UI and the plugin invoke the same database and update the same view.
initSqlJs().then(SQL => {
  const database = new SQL.Database();
  globalThis.queryPanel = {
    execute(sql) {
      const results = database.exec(sql);
      output.textContent = JSON.stringify(results);
      return {results};
    },
  };
  run.addEventListener('click', () => {
    try {
      queryPanel.execute(input.value);
    } catch (error) {
      output.textContent = error.message;
    }
  });
  run.disabled = false;
}).catch(error => { output.textContent = error.message; });
