# Changelog

## [1.1.1](https://github.com/ziptie-soft/local-decider/compare/orca-plugin-v1.1.0...orca-plugin-v1.1.1) (2026-12-03)


### Bug Fixes

* **orca-plugin:** drop the deprecated publisher; Orca takes it from the repository owner ([17a2097](https://github.com/ziptie-soft/local-decider/commit/17a20977a8f1ec911c7d3c5100c87141563b8f94))
* **orca-plugin:** install from GitHub through a root manifest and a release branch tagged vX.Y.Z ([5161298](https://github.com/ziptie-soft/local-decider/commit/51612984439e242f106c7f71e31a60fce87447d1))

## [1.1.0](https://github.com/ziptie-soft/local-decider/compare/orca-plugin-v1.0.0...orca-plugin-v1.1.0) (2026-12-03)


### Features

* **orca-plugin:** add an Install the gateway setting and keep the token out of the launcher env ([b0d6aec](https://github.com/ziptie-soft/local-decider/commit/b0d6aecb43290d89955c216ada5cd941297cffb5))
* **orca-plugin:** read the gateway bearer token from Orca's secret store ([7f5407b](https://github.com/ziptie-soft/local-decider/commit/7f5407be88ee65e5e37fd4e87f6459bf14638207))
* **orca-plugin:** report the gateway token state to the panel and add ld.token ([303ad3d](https://github.com/ziptie-soft/local-decider/commit/303ad3d2bae924e2a3c7db2a31cc32960caa64b6))
* **orca-plugin:** set the gateway token from the panel ([2b273e1](https://github.com/ziptie-soft/local-decider/commit/2b273e1b405559119f32dddab37d41562cf03849))


### Bug Fixes

* **orca-plugin:** run the terminal.send guard before the agents.list lookup ([7eace5e](https://github.com/ziptie-soft/local-decider/commit/7eace5e30d88ae7f5248e03d4da58fb7d299c38c))

## 1.0.0 (2026-12-02)


### Features

* **gateway:** decide a tool call once when several clients ask about it ([416394c](https://github.com/ziptie-soft/local-decider/commit/416394cbfc2317aebfb09f414dbfabad37987244))
* **gateway:** let one Orca routing preset name a model per agent ([7eaa357](https://github.com/ziptie-soft/local-decider/commit/7eaa357ba568e3b63cfbfa903d9dec1deb9083fd))
* **orca-plugin:** add a settings panel and command-risk mode controls ([8f1d3fc](https://github.com/ziptie-soft/local-decider/commit/8f1d3fc62d1b3b18ece02e03e8d08162cb673785))
* **orca-plugin:** add a status bar setting, fix panel states and add an Orca install guide ([819377a](https://github.com/ziptie-soft/local-decider/commit/819377aa29b2dfdef147785f0616bee3027169f3))
* **orca-plugin:** add an Orca plugin that refuses risky Claude Code tool calls ([ebf0c1f](https://github.com/ziptie-soft/local-decider/commit/ebf0c1f755c0beb479f2e2e1b5bee67db3f7bc4f))
* **orca-plugin:** keep agent hooks working under PTY wrappers ([3e950f3](https://github.com/ziptie-soft/local-decider/commit/3e950f3dcdae80211b47fb31ef054740d94a5c35))
* **orca-plugin:** notify when an Orca agent's turn needs attention ([60a27fd](https://github.com/ziptie-soft/local-decider/commit/60a27fdcd06ba9098a3172543c0073ed3d84365f))
* **orca-plugin:** offer the local-decider MCP server to Orca agents ([248187f](https://github.com/ziptie-soft/local-decider/commit/248187fe9c0f3a2e91df6b8e384186015c7b79cd))
* **orca-plugin:** publish the Orca plugin to npm ([d0a5b78](https://github.com/ziptie-soft/local-decider/commit/d0a5b7868ce25abc3250dbd92a3d9f03f9b006a7))
* **orca-plugin:** refuse risky shell commands sent to Orca terminals ([1298fc6](https://github.com/ziptie-soft/local-decider/commit/1298fc607213d53f950c22cd3e3f0f81dcd53aa6))
* **orca-plugin:** route agent launches to a model tier ([7a6971d](https://github.com/ziptie-soft/local-decider/commit/7a6971d13aaacdd85331f327bcdabea7f11c39f8))
* **orca-plugin:** share an agent's end-of-turn decision with its harness hooks ([2aac168](https://github.com/ziptie-soft/local-decider/commit/2aac168546e5446afebd78e2ffc4ad921b7b9c6a))


### Bug Fixes

* **orca-plugin:** back off routing after a failed decision and bound per-terminal state ([74dc529](https://github.com/ziptie-soft/local-decider/commit/74dc5299aed93e2b05b5fd956e4558dd66604bd6))
* **orca-plugin:** guard a terminal again once its agent has exited ([96679cc](https://github.com/ziptie-soft/local-decider/commit/96679cc634e29c45f309db74d69ba9029f4f9be7))
* **orca-plugin:** honour Mode off in routing and tighten the send guard ([c333b1a](https://github.com/ziptie-soft/local-decider/commit/c333b1a0817f6c66c4d3e25549407373b6853599))
