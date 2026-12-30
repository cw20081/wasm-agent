# ui.team.title

- [x] ui.team.brief
- [x] ui.team.route
- [x] ui.team.internal

~~~mermaid
flowchart LR
  Brief --> Research --> Strategy --> Creative --> Review --> Channels --> Budget --> Release
~~~
~~~actions
{"assign":{"skill":"campaign-role"}}
~~~
~~~flow
[
  {"kind":"ui","label":"ui.team.brief"},
  {"kind":"condition","label":"ui.team.terms","branches":{"ui.team.invalid":1,"ui.team.start":3}},
  {"kind":"skill","label":"ui.team.account","action":"assign"},
  {"kind":"skill","label":"ui.team.research","action":"assign"},
  {"kind":"skill","label":"ui.team.strategy","action":"assign"},
  {"kind":"skill","label":"ui.team.creative","action":"assign"},
  {"kind":"skill","label":"ui.team.review","action":"assign"},
  {"kind":"skill","label":"ui.team.copy","action":"assign"},
  {"kind":"skill","label":"ui.team.art","action":"assign"},
  {"kind":"skill","label":"ui.team.seo","action":"assign"},
  {"kind":"skill","label":"ui.team.social","action":"assign"},
  {"kind":"skill","label":"ui.team.crm","action":"assign"},
  {"kind":"skill","label":"ui.team.pr","action":"assign"},
  {"kind":"skill","label":"ui.team.media","action":"assign"},
  {"kind":"skill","label":"ui.team.analytics","action":"assign"},
  {"kind":"skill","label":"ui.team.producer","action":"assign"},
  {"kind":"script","label":"ui.team.budget"},
  {"kind":"result","label":"ui.team.open"}
]
~~~
{{include index.html}}
{{include shared.css}}
{{include main.js}}
