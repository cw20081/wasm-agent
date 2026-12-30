# ui.report.title

- [x] ui.report.task
- [x] ui.report.sample
- [x] ui.report.build

~~~mermaid
flowchart LR
  Sample --> Mapping --> Verify --> Report
  Verify -->|Retry| Mapping
~~~
~~~actions
{"design":{"skill":"numeric-report"}}
~~~
~~~flow
[{"kind":"ui","label":"ui.report.sample"},{"kind":"skill","label":"ui.report.build","action":"design"},{"kind":"condition","label":"ui.report.working","branches":{"ui.report.retry":2,"ui.report.total":4}},{"kind":"script","label":"ui.report.order"},{"kind":"result","label":"ui.report.shown"}]
~~~
{{include index.html}}
{{include shared.css}}
{{include main.js}}
