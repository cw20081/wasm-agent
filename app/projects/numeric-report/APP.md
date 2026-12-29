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
{{include index.html}}
{{include shared.css}}
{{include main.js}}
