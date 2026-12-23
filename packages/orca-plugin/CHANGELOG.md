# Changelog

## [1.4.1](https://github.com/ziptie-soft/local-decider/compare/orca-plugin-v1.4.0...orca-plugin-v1.4.1) (2026-12-23)


### Bug Fixes

* **orca-plugin:** name the agent, not Claude Code, in When unsure ([f975023](https://github.com/ziptie-soft/local-decider/commit/f975023f4b9086c4fd9633ded16ba9145e4303a2))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @ziptie-soft/local-decider bumped to 3.10.0

## [1.4.0](https://github.com/ziptie-soft/local-decider/compare/orca-plugin-v1.3.0...orca-plugin-v1.4.0) (2026-12-22)


### Features

* **core:** parse the gateway's offered engine fixes and doctor report ([d60b3d3](https://github.com/ziptie-soft/local-decider/commit/d60b3d3148c7c5ac10b8757a3d77158e4caaa535))
* **orca-plugin:** add engine fix buttons and Run diagnostics ([fe185b0](https://github.com/ziptie-soft/local-decider/commit/fe185b032e146cb23eadc504073aa95dd76b5531))
* **orca-plugin:** show why the engine failed with its fix, and an Upgrade engine action ([b716c47](https://github.com/ziptie-soft/local-decider/commit/b716c47114fd96f5eda20935b9f335887c60f276))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @ziptie-soft/local-decider bumped to 3.9.0

## [1.3.0](https://github.com/ziptie-soft/local-decider/compare/orca-plugin-v1.2.2...orca-plugin-v1.3.0) (2026-12-18)


### Features

* **gateway:** release host plugins with every gateway release via contract-tested devDependencies ([8bb5489](https://github.com/ziptie-soft/local-decider/commit/8bb5489108ee07eb27b0dde1537a099dd8680488))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @ziptie-soft/local-decider bumped to 3.8.0

## [1.2.2](https://github.com/ziptie-soft/local-decider/compare/orca-plugin-v1.2.1...orca-plugin-v1.2.2) (2026-12-09)


### Bug Fixes

* **orca-plugin:** offer the gateway's HTTP MCP endpoint instead of the local-decider command ([1a965f3](https://github.com/ziptie-soft/local-decider/commit/1a965f3d44ae2cf576faf6881b251b6614ddd632))

## [1.2.1](https://github.com/ziptie-soft/local-decider/compare/orca-plugin-v1.2.0...orca-plugin-v1.2.1) (2026-12-08)


### Bug Fixes

* **orca-plugin:** detect a gateway too old for Orca from its version ([3ec3691](https://github.com/ziptie-soft/local-decider/commit/3ec3691d9793e9ab2896a8b1e7de5c952fd13170))

## [1.2.0](https://github.com/ziptie-soft/local-decider/compare/orca-plugin-v1.1.1...orca-plugin-v1.2.0) (2026-12-04)


### Features

* **core:** share routing preset validation and read Orca presets ([f46c132](https://github.com/ziptie-soft/local-decider/commit/f46c13267a24b484e86b0de2152f3d803e7dd5b7))
* **launcher:** export the gateway CLI finder ([ccea661](https://github.com/ziptie-soft/local-decider/commit/ccea661dafdbf1907d848cb011800c3d9a68de06))
* **orca-plugin:** add a benchmark card ([76462e6](https://github.com/ziptie-soft/local-decider/commit/76462e6e32f7aefbd01e6d2b90059fc230a6d53a))
* **orca-plugin:** add a Models tab ([e0081b3](https://github.com/ziptie-soft/local-decider/commit/e0081b3f255d7414a43e544c896d8aa9af533914))
* **orca-plugin:** add listing screenshots and panel check scenarios ([aa446f6](https://github.com/ziptie-soft/local-decider/commit/aa446f6a545bea990e5253fce80050b386b8da98))
* **orca-plugin:** add the ld.recent request with a cached 24-hour stats window ([51cb1c5](https://github.com/ziptie-soft/local-decider/commit/51cb1c549cbf7a4581ab459a84d0eca608da3fe3))
* **orca-plugin:** choose the command-risk and routing variants ([a116dc7](https://github.com/ziptie-soft/local-decider/commit/a116dc72041a8aa23ae9c143e70e29a214e84712))
* **orca-plugin:** choose the default model ([d14e1b7](https://github.com/ziptie-soft/local-decider/commit/d14e1b7e5d49a84972f3e56829b1d6ebdd21b632))
* **orca-plugin:** download and remove models ([12b8b59](https://github.com/ziptie-soft/local-decider/commit/12b8b59bd06f6eb461fcdac2908a2f16feca958c))
* **orca-plugin:** edit the plugin's settings in the panel ([0ab1e57](https://github.com/ziptie-soft/local-decider/commit/0ab1e5727a56986ee994429512b0438c35df03a4))
* **orca-plugin:** give a decision its own model ([8ce78ba](https://github.com/ziptie-soft/local-decider/commit/8ce78ba1735b6c1c91695408633bd5325610c5b6))
* **orca-plugin:** install a gateway release younger than 72 hours on request ([babf780](https://github.com/ziptie-soft/local-decider/commit/babf7807f5ea796e35607a44d7a7d57ec32c530a))
* **orca-plugin:** map routing presets to models ([2af752d](https://github.com/ziptie-soft/local-decider/commit/2af752d26fba5292bf9b8337c78664de016bb500))
* **orca-plugin:** pick the default model from a dropdown ([9a10dee](https://github.com/ziptie-soft/local-decider/commit/9a10deef81a0986dc522e95f5a0239ca5e8d65df))
* **orca-plugin:** read and run benchmarks ([4b2ac0c](https://github.com/ziptie-soft/local-decider/commit/4b2ac0c6fd8198ae9ae2651e7da158e31ce44f24))
* **orca-plugin:** read the gateway's models ([a290f4b](https://github.com/ziptie-soft/local-decider/commit/a290f4b4dc016f7d584f0587e3f1508587c14322))
* **orca-plugin:** set the routing and end-of-turn modes from the panel ([b2c4331](https://github.com/ziptie-soft/local-decider/commit/b2c4331ce074c8f5d5f7bc3e87a66150273e4cb4))
* **orca-plugin:** set when the model unloads ([559c9f9](https://github.com/ziptie-soft/local-decider/commit/559c9f9c8eb5a7bfe87ebf5c2ebacb6231efb12b))
* **orca-plugin:** show a richer status summary when the status item is pressed ([214dc6b](https://github.com/ziptie-soft/local-decider/commit/214dc6b6ba156555576aac69ea1e1f869b8cfb42))
* **orca-plugin:** show CLI commands that work as printed ([cb211c5](https://github.com/ziptie-soft/local-decider/commit/cb211c5a7a119f30d698fd9ef04a871469a0b1b2))
* **orca-plugin:** show statistics for routing and end of turn ([ed5d7e4](https://github.com/ziptie-soft/local-decider/commit/ed5d7e4445680ed5b92735c2f901026b5dcd33ef))
* **orca-plugin:** show the 24-hour decision counts in the Command risk card ([cf10762](https://github.com/ziptie-soft/local-decider/commit/cf1076239d741c12dff8a3f1957052a199728b05))
* **orca-plugin:** show the 24-hour decision counts in the status bar tooltip ([4d1285b](https://github.com/ziptie-soft/local-decider/commit/4d1285b7cdb9ea6f8da6033a91dee8a85673d849))
* **orca-plugin:** split the panel into tabs ([d3849be](https://github.com/ziptie-soft/local-decider/commit/d3849be5680263300de3db8a9699efce54ac074e))


### Bug Fixes

* **orca-plugin:** accept a null ld.recent input and draw only a valid recent answer ([02963b2](https://github.com/ziptie-soft/local-decider/commit/02963b239f2d21030599014f87160ae66f855152))
* **orca-plugin:** keep model names readable in the Models table and model pickers ([c74acb9](https://github.com/ziptie-soft/local-decider/commit/c74acb9cd2c02040409243d0ff49514e0eaf288b))
* **orca-plugin:** keep orca imports out of panel models and skip a poll while one is in flight ([908c83f](https://github.com/ziptie-soft/local-decider/commit/908c83fc18be3486a794b1743086694b9abd8edc))
* **orca-plugin:** show the status summary as a notification ([4082121](https://github.com/ziptie-soft/local-decider/commit/4082121d3a1f7857806508a1af5e7c92c2496a1a))
* **orca-plugin:** treat an empty 24-hour window as zero and tighten the stats polling ([5883e32](https://github.com/ziptie-soft/local-decider/commit/5883e32da171590b72e7158969ab70b5b745c7b1))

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
