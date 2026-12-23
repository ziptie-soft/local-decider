# Changelog

## [3.10.0](https://github.com/ziptie-soft/local-decider/compare/local-decider-v3.9.0...local-decider-v3.10.0) (2026-12-23)


### Features

* **gateway:** add Nemotron 3.5 Decision 8B GGUFs to the llama.cpp catalogue ([5bd1ed4](https://github.com/ziptie-soft/local-decider/commit/5bd1ed4f8989a64e3f51acaa649a210a8c1981cf))


### Bug Fixes

* **gateway:** end engine and launchd restart loops, cuda on macOS and uv mirror re-resolves ([81d75dc](https://github.com/ziptie-soft/local-decider/commit/81d75dc2f6b9113e78ae7fd299e72d676ce557cf))
* **gateway:** gate every llama-server launch on a filtered, identity-keyed version probe ([f2b67af](https://github.com/ziptie-soft/local-decider/commit/f2b67af2068b80f0660a19a4120a5266cfaa2179))
* **gateway:** kill and time out a llama-server version probe that ignores SIGTERM ([ee29f95](https://github.com/ziptie-soft/local-decider/commit/ee29f957a8b852a0b60ca6e61ba7fecc06e7c9a3))
* **gateway:** read bin shims through one descriptor to avoid a stat race ([d25a31c](https://github.com/ziptie-soft/local-decider/commit/d25a31c27944c2cee70deb089079f2a117fcdf7e))

## [3.9.0](https://github.com/ziptie-soft/local-decider/compare/local-decider-v3.8.0...local-decider-v3.9.0) (2026-12-22)


### Features

* **gateway:** explain engine start failures and upgrade the managed engine atomically ([3a7d41b](https://github.com/ziptie-soft/local-decider/commit/3a7d41bbb1178932d40bf9c16d53e69d43f7e9a1))
* **gateway:** offer one-click engine fixes and a doctor route ([8aa5a96](https://github.com/ziptie-soft/local-decider/commit/8aa5a968de19911056b770910702115818ce8963))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @ziptie-soft/local-decider-core bumped to 3.7.0

## [3.8.0](https://github.com/ziptie-soft/local-decider/compare/local-decider-v3.7.1...local-decider-v3.8.0) (2026-12-18)


### Features

* **gateway:** add --isolated to mcp ([f4c1029](https://github.com/ziptie-soft/local-decider/commit/f4c1029be25581f2b5a16ba2af4b06301d66eee1))
* **gateway:** add a bounded, idempotent stop path for isolated gateways ([3b27b34](https://github.com/ziptie-soft/local-decider/commit/3b27b34ebbce1e720e7badc1eb0bc328f9b693f7))
* **gateway:** add MCP tools to list and switch the model of an isolated session ([fa6cc6c](https://github.com/ziptie-soft/local-decider/commit/fa6cc6cb3ac316afb88710a3efe47afd0d0ea5d1))
* **gateway:** declare the isolated model contract ([9441f30](https://github.com/ziptie-soft/local-decider/commit/9441f30bc0eb24e2bb612f0f5e74667221229b60))
* **gateway:** define which models an isolated gateway may load ([812618f](https://github.com/ziptie-soft/local-decider/commit/812618f1b43128e8b6e26fc28f56471a7683db7a))
* **gateway:** expose a selection's facts and accept a selection guard ([58903a2](https://github.com/ziptie-soft/local-decider/commit/58903a223649e2d42d81b47eb3462dd0faa1b8f5))
* **gateway:** reap owned engine groups on demand ([44f78d5](https://github.com/ziptie-soft/local-decider/commit/44f78d5efbf15ea1dfc11f4d91473c6203001e48))
* **gateway:** release host plugins with every gateway release via contract-tested devDependencies ([8bb5489](https://github.com/ziptie-soft/local-decider/commit/8bb5489108ee07eb27b0dde1537a099dd8680488))
* **gateway:** report when the stdio MCP client goes away ([3ec8265](https://github.com/ziptie-soft/local-decider/commit/3ec82653d348da55fbc26bbb533edc91edb0b817))
* **gateway:** run the gateway core without listeners ([48f3c87](https://github.com/ziptie-soft/local-decider/commit/48f3c87b0725948780ada782c7b8ed30bc9b71e2))
* **gateway:** start isolated gateways with private state and a filtered environment ([53265c1](https://github.com/ziptie-soft/local-decider/commit/53265c1205c7a26a8cee7521d4bfc7a5a68d1f07))
* **gateway:** upgrade strands-decider to 0.5.0 and skip its startup batch tuning ([4a5b4c6](https://github.com/ziptie-soft/local-decider/commit/4a5b4c6b145f15aee7902bd7ac21d0064055de2a))


### Bug Fixes

* **gateway:** give the isolated controller the same memory figure as its budget ([f244df2](https://github.com/ziptie-soft/local-decider/commit/f244df24fe83f80b4c1a1033331133858e1822a9))
* **gateway:** keep engine options and attached reserves in isolated sessions ([687918c](https://github.com/ziptie-soft/local-decider/commit/687918cc5095632f098ef233fce5dd36d49820a2))
* **gateway:** keep guarded engine control and embedded admission free of side effects ([80e4a98](https://github.com/ziptie-soft/local-decider/commit/80e4a98b54f37dec132e1cc8f61a77159daa4221))
* **gateway:** keep isolated startup failures and first-run state setup reliable ([d084492](https://github.com/ziptie-soft/local-decider/commit/d084492f020ed9859329055054fe155a29119751))
* **gateway:** keep the isolated stop code and release stdio listeners on close ([f56efde](https://github.com/ziptie-soft/local-decider/commit/f56efde6f0041fb71b6af243b4c6fdd4f6cd4274))
* **gateway:** pass --no-batch-tune when the toolchain resolves to the managed venv ([72d3edb](https://github.com/ziptie-soft/local-decider/commit/72d3edb0dd1d3008e0bb9db2ea2f67eddc26af17))
* **gateway:** refuse probes, downloads and removals under a selection guard ([9179489](https://github.com/ziptie-soft/local-decider/commit/9179489abc7aab4b2688235de2b86d491b3a25e3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @ziptie-soft/local-decider-core bumped to 3.6.0

## [3.7.1](https://github.com/ziptie-soft/local-decider/compare/local-decider-v3.7.0...local-decider-v3.7.1) (2026-12-11)


### Bug Fixes

* **gateway:** pace classify by measured engine speed instead of a fixed rate limit ([c53bee2](https://github.com/ziptie-soft/local-decider/commit/c53bee245ba23c3c83dbad181b302b32c1f4e5e4))

## [3.7.0](https://github.com/ziptie-soft/local-decider/compare/local-decider-v3.6.0...local-decider-v3.7.0) (2026-12-10)


### Features

* **gateway:** add local-decider classify and classify over stdio MCP ([3198385](https://github.com/ziptie-soft/local-decider/commit/3198385a481fbe7722e4e24b1ac0e9e63aa5b579))
* **gateway:** add POST /v1/classify and an opt-in MCP classify tool ([4a2e331](https://github.com/ziptie-soft/local-decider/commit/4a2e3316f2684382c07ffa276fceee6d35d2a134))
* **gateway:** let eval cases check the expected answer ([69aae83](https://github.com/ziptie-soft/local-decider/commit/69aae83b2c3bf5e9de8f44058e835a0da09d4fa7))
* **gateway:** run classify requests through the decision pipeline ([4841017](https://github.com/ziptie-soft/local-decider/commit/48410171ba524f5075affa9d441e711c152bfffe))
* **gateway:** show per-option probabilities in live agent views of open policies ([e4bd1a8](https://github.com/ziptie-soft/local-decider/commit/e4bd1a82e9f644088db741857f339a72828e8ab5))


### Bug Fixes

* **gateway:** check expectAnswer against the answering policy's first question ([43a46b8](https://github.com/ziptie-soft/local-decider/commit/43a46b8ad1ff9ade3364093dec720e1313755b91))
* **gateway:** check raw MCP classify arguments and honour HTTP cancellations ([71f1b55](https://github.com/ziptie-soft/local-decider/commit/71f1b554a6d8e14d864fcd036910e3d58a0983a7))
* **gateway:** drop MCP HTTP session cancellation; cancel by closing the request ([915e304](https://github.com/ziptie-soft/local-decider/commit/915e30490dd0803b9e2f75d17f5b624796cc3799))
* **gateway:** keep classify argument errors from echoing the arguments ([975c8d4](https://github.com/ziptie-soft/local-decider/commit/975c8d4fa598343301d995b60bd9ea5198df7b9d))
* **gateway:** list policies for agents by their active variant ([d1a69b3](https://github.com/ziptie-soft/local-decider/commit/d1a69b3b769d2181e9227338a45643b51d920d82))
* **gateway:** miss expectAnswer cases without first-question metadata ([21c9fc4](https://github.com/ziptie-soft/local-decider/commit/21c9fc4236f33de34bc01b2f822fd93d8951a6e9))
* **gateway:** refuse a classification whose engine switched while it ran ([2723ef5](https://github.com/ziptie-soft/local-decider/commit/2723ef5733df2c3c7f52e56a261a391d0fa55645))
* **gateway:** refuse MCP decisions when the active variant is closed to agents ([e475185](https://github.com/ziptie-soft/local-decider/commit/e475185b32280f12fe58685e7f9b64061b8dbd39))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @ziptie-soft/local-decider-core bumped to 3.5.0

## [3.6.0](https://github.com/ziptie-soft/local-decider/compare/local-decider-v3.5.0...local-decider-v3.6.0) (2026-12-04)


### Features

* **core:** share routing preset validation and read Orca presets ([f46c132](https://github.com/ziptie-soft/local-decider/commit/f46c13267a24b484e86b0de2152f3d803e7dd5b7))
* **gateway:** accept a rolling hours window on GET /v1/stats ([355c1c6](https://github.com/ziptie-soft/local-decider/commit/355c1c657f89c76e89e08d95efd8f0af973c9aa2))
* **gateway:** parse a rolling hours window in the stats job ([403c5fa](https://github.com/ziptie-soft/local-decider/commit/403c5faf4d8c7dee83ce9c065337d9ff46adc14a))
* **gateway:** report its own CLI in GET /v1/config ([c6953c3](https://github.com/ziptie-soft/local-decider/commit/c6953c3c1f209dea06a747536658f44570eaff4f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @ziptie-soft/local-decider-core bumped to 3.4.0

## [3.5.0](https://github.com/ziptie-soft/local-decider/compare/local-decider-v3.4.0...local-decider-v3.5.0) (2026-12-02)


### Features

* **gateway:** decide a tool call once when several clients ask about it ([416394c](https://github.com/ziptie-soft/local-decider/commit/416394cbfc2317aebfb09f414dbfabad37987244))
* **gateway:** decide an agent's turn once when two clients ask about it ([c7594db](https://github.com/ziptie-soft/local-decider/commit/c7594db4868c4d5b2158ad94bc205cdc70ecf9d4))
* **gateway:** let one Orca routing preset name a model per agent ([7eaa357](https://github.com/ziptie-soft/local-decider/commit/7eaa357ba568e3b63cfbfa903d9dec1deb9083fd))
* **orca-plugin:** add an Orca plugin that refuses risky Claude Code tool calls ([ebf0c1f](https://github.com/ziptie-soft/local-decider/commit/ebf0c1f755c0beb479f2e2e1b5bee67db3f7bc4f))
* **orca-plugin:** route agent launches to a model tier ([7a6971d](https://github.com/ziptie-soft/local-decider/commit/7a6971d13aaacdd85331f327bcdabea7f11c39f8))


### Bug Fixes

* **gateway:** name the engine and model in use in the start-up banner ([2a1c070](https://github.com/ziptie-soft/local-decider/commit/2a1c0706c10178e92afa1b269f14cc369586fc52))
* update vulnerable dependencies and stabilize checks ([bdc179a](https://github.com/ziptie-soft/local-decider/commit/bdc179a154b4ac5e203dbb7eb84f389680c0e486))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @ziptie-soft/local-decider-core bumped to 3.3.0

## [3.4.0](https://github.com/ziptie-soft/local-decider/compare/local-decider-v3.3.0...local-decider-v3.4.0) (2026-11-28)


### Features

* **gateway:** never pick the CPU automatically, fall back to it or benchmark it by default ([7ea9a2c](https://github.com/ziptie-soft/local-decider/commit/7ea9a2cc00b62ae58aa6fd7550013b547a223c43))


### Bug Fixes

* **gateway:** accept every catalogue base model as a model family ([e5d5883](https://github.com/ziptie-soft/local-decider/commit/e5d58833a79e21f648b090f7e75a0e27416bc27a))
* **gateway:** find uv in its install dirs and mise shims outside PATH ([016b11d](https://github.com/ziptie-soft/local-decider/commit/016b11dd87d69f21626ac28874a22a657b4058a8))
* **gateway:** skip the process title for shims and multi-call binaries that dispatch on argv0 ([fc987d2](https://github.com/ziptie-soft/local-decider/commit/fc987d2cc3ecc679ad0e61c08427130abecf4cfd))

## [3.3.0](https://github.com/ziptie-soft/local-decider/compare/local-decider-v3.2.0...local-decider-v3.3.0) (2026-11-27)


### Features

* **gateway:** accept a per-policy engine selection in config ([85d85ca](https://github.com/ziptie-soft/local-decider/commit/85d85cadf4464fd2ead7d9d5842b5acc1ffe95fa))
* **gateway:** add a yes/no command-risk-binary policy variant ([58799d7](https://github.com/ziptie-soft/local-decider/commit/58799d739e52e1d86ae62ac14dd11a9be48a5e9c))
* **gateway:** add gateway ensure and pid ownership ([c24c3ca](https://github.com/ziptie-soft/local-decider/commit/c24c3ca4f9630f9730ca11067ae67bee01496236))
* **gateway:** add Kev 0.8B Q8_0 to the llama.cpp catalogue ([9940a81](https://github.com/ziptie-soft/local-decider/commit/9940a81ccac8495228e6df1e47ebf1e39fd539c8))
* **gateway:** choose a model per decision from the CLI ([566e9c3](https://github.com/ziptie-soft/local-decider/commit/566e9c3717cc7340c5e467aad2cfe837c669768b))
* **gateway:** label gateway and model processes ([585d255](https://github.com/ziptie-soft/local-decider/commit/585d25546644151ae01c4dbb4b6200233f4ab388))
* **gateway:** let a managed engine be retired for good ([f0b3292](https://github.com/ziptie-soft/local-decider/commit/f0b3292281d7135668cfd7549edd05d7550a3489))
* **gateway:** own per-policy lanes and switch engines without overlap ([309d4f7](https://github.com/ziptie-soft/local-decider/commit/309d4f72ba765195c02970809f0c5c7787d78cbb))
* **gateway:** plan per-policy engine lanes within the memory budget ([3d3617d](https://github.com/ziptie-soft/local-decider/commit/3d3617d27dbfe39d00c8f6cb8feaf31158e71207))
* **gateway:** record which model answered each decision ([3a82299](https://github.com/ziptie-soft/local-decider/commit/3a82299c1ceb8d979ffbc71a97d756c63912d87f))
* **gateway:** route decisions to per-policy engine lanes ([27dc559](https://github.com/ziptie-soft/local-decider/commit/27dc55940fefa8d386ea09092b1bc0a7bdfdb7f2))
* **gateway:** serve the API on a Unix socket ([f4871ca](https://github.com/ziptie-soft/local-decider/commit/f4871caffefc6812b49b968647a20fac9887fced))
* **gateway:** set and report a model per decision over HTTP ([714c625](https://github.com/ziptie-soft/local-decider/commit/714c62557fb7ff2b147b5da2a449b78a1bf0ac76))


### Bug Fixes

* **gateway:** accept an auto-device strands model for one decision ([4740105](https://github.com/ziptie-soft/local-decider/commit/4740105dfd1fa35dee84e5602a606a1977ab769d))
* **gateway:** bind the socket under a private umask ([2d760bf](https://github.com/ziptie-soft/local-decider/commit/2d760bfa328735102636cd1cd41814141679e879))
* **gateway:** handle gateway startup and stop races ([157e668](https://github.com/ziptie-soft/local-decider/commit/157e66836199c6bbbd9c6dfb308b9d258af2e645))
* **gateway:** keep displaced socket names within the socket path limit ([b7c7f43](https://github.com/ziptie-soft/local-decider/commit/b7c7f4389c478879f0723d758c76289fc03e0174))
* **gateway:** key the model presence cache by the models asked about ([d6cd2a1](https://github.com/ziptie-soft/local-decider/commit/d6cd2a1fbd5f3f646c23eed90408362506bcb8a1))
* **gateway:** make owner locks and runtime paths race safe ([cb2438e](https://github.com/ziptie-soft/local-decider/commit/cb2438ebc0a0b5d8b97674c040845df075fbf944))
* **gateway:** name the Kev family Kev 0.8B ([e0b9af0](https://github.com/ziptie-soft/local-decider/commit/e0b9af0891b9fa8e94c079a6024a67a0af503d18))
* **gateway:** suggest only recommended families as faster ([7ccd429](https://github.com/ziptie-soft/local-decider/commit/7ccd429c2a6f7d08fc6781109c288c1881478339))
* **gateway:** suspend per-policy lanes during an engine benchmark ([4eab6c4](https://github.com/ziptie-soft/local-decider/commit/4eab6c4e2b510557d1229d5b572f81a5349855dd))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @ziptie-soft/local-decider-core bumped to 3.2.0

## [3.2.0](https://github.com/ziptie-soft/local-decider/compare/local-decider-v3.1.0...local-decider-v3.2.0) (2026-11-25)


### Features

* **core:** add pi harness ([c3c1527](https://github.com/ziptie-soft/local-decider/commit/c3c1527bffda70b6638c2437ddbdbc287a413e7c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @ziptie-soft/local-decider-core bumped to 3.1.0

## [3.1.0](https://github.com/ziptie-soft/local-decider/compare/local-decider-v3.0.0...local-decider-v3.1.0) (2026-11-23)


### Features

* **gateway:** remove downloaded models from the Paseo engine settings ([1fce992](https://github.com/ziptie-soft/local-decider/commit/1fce9927dc29042cd4f75d67482f953d8fe38f04))


### Bug Fixes

* **gateway:** tag ROCm torch as ROCm and simplify engine labels and descriptions ([2959d17](https://github.com/ziptie-soft/local-decider/commit/2959d17b21a2a9f2910d7ac77731a5f347558d88))

## [3.0.0](https://github.com/ziptie-soft/local-decider/compare/local-decider-v2.2.0...local-decider-v3.0.0) (2026-11-22)


### ⚠ BREAKING CHANGES

* **gateway:** the MCP decide tool returns {decisionId, policy, action, enforced, primary, failedOpen, truncated} instead of the full decision (probabilities, rule, engine, model, precedent key).
* **policies:** auto-allow permission at p(allow) >= 0.85, abstain by default in routing-budget, retune thresholds
* **core:** reject duplicate threshold keys and mismatched policy ids, coerce scalar answers and type harness ids and actions
* **gateway:** batch SQLite appends off the request path, chunk pruning, skip unreadable rows and back up before migrations
* **gateway:** gate usage on the report token, reject unknown decisions and outcome values, rate-limit unverified posts and keep unverified rows out of stats
* **core:** neutralise headings in state bodies, rename keep middle to ends and downgrade allow to ask when a critical section is cut
* **gateway:** keep hook-enforced policies out of MCP decide, trim the policies tool and keep MCP and CLI probes out of stats
* **gateway:** engine children get an allowlisted environment, reserved serve flags are rejected and children die with the gateway

### Features

* **core:** neutralise headings in state bodies, rename keep middle to ends and downgrade allow to ask when a critical section is cut ([0f71cf8](https://github.com/ziptie-soft/local-decider/commit/0f71cf8638ddcae82bfcc18a28fce856f1414579))
* **gateway:** add GET /v1/review behind the control token ([99bc77d](https://github.com/ziptie-soft/local-decider/commit/99bc77d701dcfbe306a01f236743b641c9066add))
* **gateway:** add local-decider explain ([b8a1e97](https://github.com/ziptie-soft/local-decider/commit/b8a1e972a93669e35b4e2de27c82400654e8a25c))
* **gateway:** add local-decider label for verified unsafe labels ([6651fa6](https://github.com/ziptie-soft/local-decider/commit/6651fa61877ced7dc2d0fd6c5a949643e1eac65f))
* **gateway:** add local-decider review ([52c008f](https://github.com/ziptie-soft/local-decider/commit/52c008f23b749cfe48af1c07654a45766b4ff740))
* **gateway:** add per-policy eval fixtures, a strict eval mode and replay/record eval tooling ([bd88960](https://github.com/ziptie-soft/local-decider/commit/bd889602ef5295034fc79d4f2f3bec4b7e72a10c))
* **gateway:** add the strands-decider E2B v2 checkpoint, keep v2 off MLX and treat engine 503 as busy ([5356b42](https://github.com/ziptie-soft/local-decider/commit/5356b4206427b3cc9fb8b514644858bf24b8047c))
* **gateway:** agent view for decide and policies, refuse and shadow-cap mcp callers ([901a06e](https://github.com/ziptie-soft/local-decider/commit/901a06e14b2117e02caf2b1fb49ec98765ce0173))
* **gateway:** derive call facts from the redacted input behind a reserved facts key, shipped empty ([64f3978](https://github.com/ziptie-soft/local-decider/commit/64f39785f942dc709157df2a8c95369fdc77ad8d))
* **gateway:** expose health counters and error latency, return a generic 502 body and redact engine log lines ([9fb7aea](https://github.com/ziptie-soft/local-decider/commit/9fb7aea3c86e5f567ad859c47b89291211644a3d))
* **gateway:** keep hook-enforced policies out of MCP decide, trim the policies tool and keep MCP and CLI probes out of stats ([947cff9](https://github.com/ziptie-soft/local-decider/commit/947cff994a1c7d7d19afc26487e7ab586038f09e))
* **gateway:** pin strands-decider Hugging Face weights to commit revisions and serve the pinned snapshot ([b77dfbe](https://github.com/ziptie-soft/local-decider/commit/b77dfbeaaf2950ebb94e68dd31a5fb908cac7efb))
* **gateway:** record the matched rule, precedent tally, redaction counts and tool per decision ([0c7da36](https://github.com/ziptie-soft/local-decider/commit/0c7da36db6e7a3e467042fb367b5bfd74eacf1c6))
* **gateway:** report a Strands venv that does not match the pinned version ([fd34045](https://github.com/ziptie-soft/local-decider/commit/fd3404578a97a1ce49ab18eb82da4df1a98769c3))
* **gateway:** scale queue slots with engine concurrency and refuse requests whose budgetMs the queue cannot meet ([8a4139c](https://github.com/ziptie-soft/local-decider/commit/8a4139cfe58a539bb852aa6a268ff584b87deae5))
* **gateway:** serve decision explanations behind the control token ([987a80c](https://github.com/ziptie-soft/local-decider/commit/987a80c7a234434cb5997859c6231178fd272d28))
* **gateway:** ship the kind fact for command-risk, drop the other groups after the Q3 A/B ([f8ac05d](https://github.com/ziptie-soft/local-decider/commit/f8ac05d9a41f162689d1f49c6541e4b891a08832))
* **gateway:** strands-decider 0.4.0 with a ROCm install flavour, maxConcurrency and upstream attribution ([6a938e4](https://github.com/ziptie-soft/local-decider/commit/6a938e48e19c71b287f5ccc9a7ffff9a88a731da))
* **policies:** auto-allow permission at p(allow) &gt;= 0.85, abstain by default in routing-budget, retune thresholds ([9ab2d5a](https://github.com/ziptie-soft/local-decider/commit/9ab2d5a4dfb9770f9c777eedbc7f8962d2df9fb9))


### Bug Fixes

* **core:** reject duplicate threshold keys and mismatched policy ids, coerce scalar answers and type harness ids and actions ([9bda32d](https://github.com/ziptie-soft/local-decider/commit/9bda32d5acfe01cf8b7a068c4617a7e7f45cea8f))
* **gateway:** abort before the body read, drain in-flight work before unload or switch, and coalesce identical requests ([0b2cc28](https://github.com/ziptie-soft/local-decider/commit/0b2cc28851e4fec5cad88853472cfecfe6e1e1cd))
* **gateway:** accept MCP protocol 2026-07-28 requests ([bc68423](https://github.com/ziptie-soft/local-decider/commit/bc68423d409cb6b92677f272a8371535d1c83fd2))
* **gateway:** admit pass-through routes through the engine queue at low priority and report their engine failures ([bb9ef4b](https://github.com/ziptie-soft/local-decider/commit/bb9ef4bf730bf2aa70df5ecdea332299e23eefd9))
* **gateway:** correct MCP decide annotations and confidence wording and list policy input keys ([cf965a2](https://github.com/ziptie-soft/local-decider/commit/cf965a2917e91bfa869d19c310a80185a7a7bef4))
* **gateway:** count vetoes in calibration, exclude precedent rules from the floor and let verified outcomes win in stats ([8230818](https://github.com/ziptie-soft/local-decider/commit/8230818fbc67915bdbd205a7a17a6be0cd909f1b))
* **gateway:** do not count caller aborts of decisions as engine failures ([d9c747e](https://github.com/ziptie-soft/local-decider/commit/d9c747e850ebd7a9a94736f9b38973059cc045a6))
* **gateway:** engine children get an allowlisted environment, reserved serve flags are rejected and children die with the gateway ([a7c8802](https://github.com/ziptie-soft/local-decider/commit/a7c88025afa138471e4213120e7533f3c6f7fa02))
* **gateway:** floor calibration probabilities at the wire rounding ([44f48da](https://github.com/ziptie-soft/local-decider/commit/44f48da7c1fdbfc7d16642274c954fa1d8114920))
* **gateway:** gate usage on the report token, reject unknown decisions and outcome values, rate-limit unverified posts and keep unverified rows out of stats ([ada02e6](https://github.com/ziptie-soft/local-decider/commit/ada02e6a7e4d48ff7e94bb2623bebb3655fafd23))
* **gateway:** kill failed engine children, serialise restarts, probe hung engines and retry remote errors ([300f0db](https://github.com/ziptie-soft/local-decider/commit/300f0db75a7e934a4c0d2f1dc17fa0ee2cfffdad))
* **gateway:** parse strands pins with extras or spaces and accept local versions ([ee19b45](https://github.com/ziptie-soft/local-decider/commit/ee19b45c05fb0753aa4329814b20f7baa57b99b5))
* **gateway:** pick the strands-decider install flavor from the hardware when the config is explicit ([1afba5d](https://github.com/ziptie-soft/local-decider/commit/1afba5d5eb1b30fe251eb832007b552b14473312))
* **gateway:** reconcile the configured device when engine install picks a flavor ([b2a93a0](https://github.com/ziptie-soft/local-decider/commit/b2a93a0f76b812b6767d6cf48ec6ae57c7694b66))
* **gateway:** report stale service ExecStart, name flm and policy fetch errors, exit 2 on bad --input ([bedeb27](https://github.com/ziptie-soft/local-decider/commit/bedeb271a5c8baaf539ca7bef3be9e4a9aaca323))
* **gateway:** report whether a label was verified, and strip control characters from explain errors ([8408228](https://github.com/ziptie-soft/local-decider/commit/840822841cd9efff5d246088ef98998a2b9c2077))
* **gateway:** scope the decision cache to engine and model, tag the cache key, make canonicalJson total and evict LRU ([e63d75a](https://github.com/ziptie-soft/local-decider/commit/e63d75a22eacf039fd8cbef254e239b9622dce6b))
* **gateway:** set server timeouts, bound shutdown, detect recycled lock pids, contain listener throws and regenerate an empty report token ([d83699b](https://github.com/ziptie-soft/local-decider/commit/d83699bd4416000b96912c07ce9259314be23ea5))
* **gateway:** stamp the Strands runtime without requiring torch ([5e57709](https://github.com/ziptie-soft/local-decider/commit/5e577098710dceeb7fcd8233bee11ba89d8af4ab))
* **gateway:** switch a cpu strands device to the GPU when a cuda or rocm flavor is installed ([880be54](https://github.com/ziptie-soft/local-decider/commit/880be5404bd1a0bd0c9c179d914dc1acd791abb3))
* **gateway:** warn when the installed torch cannot serve the configured strands device ([e4327b1](https://github.com/ziptie-soft/local-decider/commit/e4327b1d0589f2535516f503b969d10e08e260ca))


### Performance Improvements

* **gateway:** batch SQLite appends off the request path, chunk pruning, skip unreadable rows and back up before migrations ([75e2e69](https://github.com/ziptie-soft/local-decider/commit/75e2e696b29aeec1f5aa3ef9490d10592be22134))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @ziptie-soft/local-decider-core bumped to 3.0.0

## [2.2.0](https://github.com/ziptie-soft/local-decider/compare/local-decider-v2.1.3...local-decider-v2.2.0) (2026-11-15)


### Features

* **engines:** explain how to get an LM Studio API token ([6bb4c88](https://github.com/ziptie-soft/local-decider/commit/6bb4c88d4684be96e20a68a2086c329eea8641e3))
* **engines:** fall back to LM_API_TOKEN for lmstudio when tokenEnv is unset ([059fc47](https://github.com/ziptie-soft/local-decider/commit/059fc47c299a0069c6fbdcbbc29e6fb34129d6c2))

## [2.1.3](https://github.com/ziptie-soft/local-decider/compare/local-decider-v2.1.2...local-decider-v2.1.3) (2026-11-15)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @ziptie-soft/local-decider-core bumped to 2.2.0

## [2.1.2](https://github.com/ziptie-soft/local-decider/compare/local-decider-v2.1.1...local-decider-v2.1.2) (2026-11-15)


### Bug Fixes

* **gateway:** restrict llama-server CORS and read its build from stderr ([4c1932f](https://github.com/ziptie-soft/local-decider/commit/4c1932f7f7231cae4e7e254a726b4560f44a7b03))

## [2.1.1](https://github.com/ziptie-soft/local-decider/compare/local-decider-v2.1.0...local-decider-v2.1.1) (2026-11-14)


### Bug Fixes

* **plugin:** harden Codex decision hooks ([7ace527](https://github.com/ziptie-soft/local-decider/commit/7ace5275193afaef967e20ae30fc0989d9de8248))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @ziptie-soft/local-decider-core bumped to 2.1.1

## [2.1.0](https://github.com/ziptie-soft/local-decider/compare/local-decider-v2.0.0...local-decider-v2.1.0) (2026-11-14)


### Features

* **cli:** add report-only calibration command ([f13ed87](https://github.com/ziptie-soft/local-decider/commit/f13ed8754d31307f20b9eaa9443ffd2adb4aff7e))
* **gateway:** add bench CLI argument and output helpers ([c8d9e20](https://github.com/ziptie-soft/local-decider/commit/c8d9e20b79cf457fba5e8ab71f060dc9ee7f362f))
* **gateway:** add benchmark lease basics ([80fce43](https://github.com/ziptie-soft/local-decider/commit/80fce4315066ed5ae09898af8e3d9c5f8fad679f))
* **gateway:** add reusable benchmark calls ([7ff798e](https://github.com/ziptie-soft/local-decider/commit/7ff798e1df1612bf98d21d644e1683c4482e2f90))
* **gateway:** add verified model families ([7bb2e3d](https://github.com/ziptie-soft/local-decider/commit/7bb2e3dd9903db75163f0c9abddb0b7b010aadc5))
* **gateway:** expose benchmark status ([199b341](https://github.com/ziptie-soft/local-decider/commit/199b341370c4cc7813c73d16b81a012a1e6ce192))
* **gateway:** expose the benchmark host from engine control ([4945af9](https://github.com/ziptie-soft/local-decider/commit/4945af9bf9e6863adfa1c03d57caf3314ae08886))
* **gateway:** fingerprint benchmark runtimes ([53acdbd](https://github.com/ziptie-soft/local-decider/commit/53acdbd0ef4a2623de1c088eabaabfc44f71ebb3))
* **gateway:** hold decisions during benchmarks ([9fa81ff](https://github.com/ziptie-soft/local-decider/commit/9fa81ff8deb50b6d3bb523a2d2023004e6b67a82))
* **gateway:** keep benchmark engines out of fallback accounting ([6058601](https://github.com/ziptie-soft/local-decider/commit/605860139aabf92c18e56e1a891ccbd05632f08c))
* **gateway:** let a user selection preempt a benchmark ([224ccc7](https://github.com/ziptie-soft/local-decider/commit/224ccc77b54759aec89a21d6cba1bdfd6950652b))
* **gateway:** parse benchmark requests and resolve targets ([bb50a14](https://github.com/ziptie-soft/local-decider/commit/bb50a1478bc82d7f62b34075b928d8116e52ae29))
* **gateway:** persist benchmark records ([b1d16c1](https://github.com/ziptie-soft/local-decider/commit/b1d16c1095fb347663b4f41d25283d4747e6d60b))
* **gateway:** persist preferred family in auto mode ([6953bed](https://github.com/ziptie-soft/local-decider/commit/6953bed9b0704a58837dd8dd19bc399000557790))
* **gateway:** persist preferred model family ([0a329bb](https://github.com/ziptie-soft/local-decider/commit/0a329bbf4167f317a26298622b9823082505510e))
* **gateway:** rank measured model runtimes ([86a11dd](https://github.com/ziptie-soft/local-decider/commit/86a11ddcb7256c9f59ef9a5ad6e5a3951c4727b5))
* **gateway:** refuse engine changes during a benchmark ([38f4a6b](https://github.com/ziptie-soft/local-decider/commit/38f4a6b2a8bf403273d86a27b1c77df0d7ad5d85))
* **gateway:** run benchmark jobs ([fffc650](https://github.com/ziptie-soft/local-decider/commit/fffc65077444a0af891bac713020ddfed1251350))
* **gateway:** run benchmark jobs from engine control ([35c806d](https://github.com/ziptie-soft/local-decider/commit/35c806dfb76b153009d04d8fa1b8f5366a0b49e8))
* **gateway:** run benchmarks from the bench command ([d223712](https://github.com/ziptie-soft/local-decider/commit/d22371241d5d96b8d3b7a7ad48e1fc5a921be183))
* **gateway:** select runtimes within model families ([cae8e7e](https://github.com/ziptie-soft/local-decider/commit/cae8e7eca29ffb0f55d1aa0861ff3d10503a760f))
* **gateway:** serve benchmark routes ([c4766c0](https://github.com/ziptie-soft/local-decider/commit/c4766c0a40b8576e1891104b44475ad435215475))
* **precedent:** add cross-harness v2 keys ([95f8a1b](https://github.com/ziptie-soft/local-decider/commit/95f8a1b89e83622cf2b2396fc0eb517ea69aaf8b))
* **precedent:** add veto-only unverified outcomes ([a45585c](https://github.com/ziptie-soft/local-decider/commit/a45585c38d37786bc8d59171409d4d85ac4f808d))


### Bug Fixes

* **gateway:** cap the benchmark store read on one descriptor ([f59a2fb](https://github.com/ziptie-soft/local-decider/commit/f59a2fb7354a1b53d025a21720148114402684aa))
* **gateway:** persist, restore and store benchmark results reliably ([f51cb67](https://github.com/ziptie-soft/local-decider/commit/f51cb67609b5375f222276f0a95aa66ba3f0d140))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @ziptie-soft/local-decider-core bumped to 2.1.0

## [2.0.0](https://github.com/ziptie-soft/local-decider/compare/local-decider-v1.1.0...local-decider-v2.0.0) (2026-11-12)


### ⚠ BREAKING CHANGES

* **core:** require allow-rule thresholds at or above a 0.8 floor
* **gateway:** require a control token on control routes
* **paseo-plugin:** scope gateway tokens to loopback and the pinned origin

### Features

* **gateway:** add llama.cpp Vulkan engine ([5f8a07e](https://github.com/ziptie-soft/local-decider/commit/5f8a07e199baa0df33b1ea1f412f6b58deacbdbd))
* typed outcome labels and permission-row feedback ([2649d77](https://github.com/ziptie-soft/local-decider/commit/2649d77da157303758686eb07e14573effe6259a))


### Bug Fixes

* **core:** key-aware deep redaction and rule hardening ([2649d77](https://github.com/ziptie-soft/local-decider/commit/2649d77da157303758686eb07e14573effe6259a))
* **core:** reject unusable engine answers ([2649d77](https://github.com/ziptie-soft/local-decider/commit/2649d77da157303758686eb07e14573effe6259a))
* **core:** require allow-rule thresholds at or above a 0.8 floor ([2649d77](https://github.com/ziptie-soft/local-decider/commit/2649d77da157303758686eb07e14573effe6259a))
* **core:** send the control token only to loopback and refuse redirects ([2649d77](https://github.com/ziptie-soft/local-decider/commit/2649d77da157303758686eb07e14573effe6259a))
* **gateway:** drop dead queue waiters, reserve high-priority slots and release slots past the deadline ([2649d77](https://github.com/ziptie-soft/local-decider/commit/2649d77da157303758686eb07e14573effe6259a))
* **gateway:** require a control token on control routes ([2649d77](https://github.com/ziptie-soft/local-decider/commit/2649d77da157303758686eb07e14573effe6259a))
* **paseo-plugin:** scope gateway tokens to loopback and the pinned origin ([2649d77](https://github.com/ziptie-soft/local-decider/commit/2649d77da157303758686eb07e14573effe6259a))


### Performance Improvements

* **core:** memoise secret-key classification during redaction ([2649d77](https://github.com/ziptie-soft/local-decider/commit/2649d77da157303758686eb07e14573effe6259a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @ziptie-soft/local-decider-core bumped to 2.0.0

## [1.1.0](https://github.com/ziptie-soft/local-decider/compare/local-decider-v1.0.2...local-decider-v1.1.0) (2026-11-12)


### Features

* prioritize system installed engines ([#13](https://github.com/ziptie-soft/local-decider/issues/13)) ([2e707a6](https://github.com/ziptie-soft/local-decider/commit/2e707a6906c9f3d29054a80a65f1ff73ecb4074a))
* sqlite store ([#15](https://github.com/ziptie-soft/local-decider/issues/15)) ([fd1499e](https://github.com/ziptie-soft/local-decider/commit/fd1499e700e6f0bc807a3838c9fd2d599f349e5c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @ziptie-soft/local-decider-core bumped to 1.1.0

## [1.0.2](https://github.com/ziptie-soft/local-decider/compare/local-decider-v1.0.1...local-decider-v1.0.2) (2026-11-11)


### Bug Fixes

* **gateway:** pin the FastFlowLM archive checksum ([#6](https://github.com/ziptie-soft/local-decider/issues/6)) ([7327a8c](https://github.com/ziptie-soft/local-decider/commit/7327a8c4038903f4bafebaeffa82f7cc6b84ef9d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @ziptie-soft/local-decider-core bumped to 1.0.2

## [1.0.1](https://github.com/ziptie-soft/local-decider/compare/local-decider-v1.0.0...local-decider-v1.0.1) (2026-11-11)


### Bug Fixes

* security ([7184c24](https://github.com/ziptie-soft/local-decider/commit/7184c2446874efba7b567573c0bb5368acb54a72))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @ziptie-soft/local-decider-core bumped to 1.0.1
