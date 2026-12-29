# Changelog


## [5.17.1](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.17.0...v5.17.1) (2026-12-29)


### 🐛 问题修复

* **shou:** 补全近代史题库缺失的84道填空题 ([2837cb8](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/2837cb8385bb8410a229e0f595220aab64705515))
* **zhs:** 共享课考试输入验证码进入答题页后自动接管，无需刷新 ([d406c21](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d406c2181204467fe02d4e3fa95581a0cf3e74b4))
* **zhs:** 智慧树考试输入验证码进入答题页后自动接管，无需刷新 ([8cffad3](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/8cffad3c55d6cd098aa855dd2c3269b3a8677124))

## [5.17.0](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.16.0...v5.17.0) (2026-12-21)


### ✨ 新功能

* **ai:** 新增「强制联网搜索」开关，打开后提示词明确要求必须联网搜索查证 ([2dfedea](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/2dfedea5d594150a9e300453d8f3a000ffa7ea8f))
* **common:** 面板新增「清理题库缓存」按钮 ([bb5213f](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/bb5213f7ac87151519200ca0f72ca606eec93ff1))
* **zhs:** 新智慧课适配掌握度（熟练度）提升全流程 ([c3c9195](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/c3c91956b86891ca68af65ae05e00e1de6e4a24d))
* **zhs:** 适配智慧树课程问答自动回答（上限/跳过已答/自动点赞/看门狗与列表刷新） ([f0a987a](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/f0a987afbc855c560cf956ac0251fe1772411317))
* **zhs:** 问答自动回答支持自动切换全部问题列表并放慢节奏等待页面加载 ([ecbb6b9](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/ecbb6b9123e5aa4a3e2ebdb03bf0f8b131d7767e))


### 🐛 问题修复

* **ext:** MAIN world 改为 manifest 静态注入，修复启动后页面板不出现 ([dadbee7](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/dadbee7574dcd10484fbd7773ac0c4113a23e76d))
* **shou:** 修复思政考试自动交卷弹窗拦截与判断题题库回退 ([02e6c5a](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/02e6c5a2519456b0f10ccc89ca8470144118bb6b))
* **zhs:** 修复 AI 教学中心考试页 SPA 进入后不自动答题 ([c4b2d7f](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/c4b2d7ff7eda57cd67e09450c7ff95cc4fc88a37))
* **zhs:** 掌握度重做时把「上次答错误答案」写进 AI 提示词并跳过题库缓存 ([dc5fb5e](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/dc5fb5e0741a98bf2f55d4b3350694b97612c018))
* **zhs:** 掌握度错题不再从解析文字猜答案，直接交给 AI 重做 ([b565b08](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/b565b084ccbfc9b0d898f74c5ed91685049d56cb))
* **zhs:** 掌握度错题订正提示合并历轮错误答案，不再只带最近一轮 ([d4084e2](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d4084e2af884fee0b048a6490266e79a604c243a))
* **zhs:** 新智慧课解析页从错题解析文字识别正确答案并记录 ([fd0e7bd](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/fd0e7bd074b30331c7510cef69105275b2e71fa1))
* **zhs:** 智慧课弹窗测验提交后等站点自动关闭，避免关闭图标点击超时 ([c916c64](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/c916c6444a277defe527380f9095c5828a563f96))
* **zhs:** 答错的题一并从题库缓存中清掉，不再命中错误缓存答案 ([55e388a](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/55e388a8d45797697f20d6fad8446628755f1710))

## [5.16.0](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.15.2...v5.16.0) (2026-12-17)


### ✨ 新功能

* **panel:** 悬浮面板支持收起为可拖动悬浮图标 ([c268141](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/c268141e743b9edf60fa7dd066558c384f790473))
* **scripts:** 适配高校思政课在线练习系统并内置近代史题库 ([b043639](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/b04363933744e5d8dc18819bb7bc12e7777ae784))

## [5.15.2](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.15.1...v5.15.2) (2026-12-16)


### 🐛 问题修复

* **signin:** 对齐新版超星签到协议并支持远程上传拍照图片 ([23b040e](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/23b040e66e0f1d69b7034d29781c1d34aadd5dd1))

## [5.15.1](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.15.0...v5.15.1) (2026-12-16)


### 🐛 问题修复

* **yuketang:** 修复判断题√不勾选并进一步对齐作答逻辑 ([0474391](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/0474391a4731b04c70d64db6ce9a7c70dea4841b))

## [5.15.0](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.14.0...v5.15.0) (2026-12-15)


### ✨ 新功能

* **ai:** 联网搜索适配符合 DeepSeek 联网搜索 API 规范的接口 ([22f13b5](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/22f13b59517774d0ec327c7cb6d612e5415ef826))
* **ble:** 支持蓝牙信标配置导入导出 ([a6222f8](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/a6222f885684c0cc66a2a75d789e7c06fb559a0d))
* **work:** 优化动态结果展示与平台适配 ([0b1c8fc](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/0b1c8fc4d5dfcc010e4b3cd503238d03c721779e))
* **work:** 优化带图题提取与多模态作答 ([64b44e7](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/64b44e70b79616c16a5d93da91bc2634b8a73ef3))
* **yuketang:** 支持作业自测逐题作答、自动考试与字体动态解密 ([bbbd0c8](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/bbbd0c8aad239b8537b027fa76754b889fb3fc43))

## [5.14.0](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.13.0...v5.14.0) (2026-12-14)


### ✨ 新功能

* **ai:** 参考资料支持追加自定义提示词 ([04973db](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/04973db8808485b23f2b12aa926a8b110e744821))
* **desktop:** 支持外部扩展插件与简洁模式插件管理 ([7fb729c](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/7fb729ca5e19442c0589c202efc1deeb36650949))
* **website:** 官网加入蓝牙打卡与签到打卡合并板块 ([6578fae](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/6578faefb91fed11c84f3a5bf2ca90bd8f939de5))


### 🐛 问题修复

* **chinahrt:** 学习页上报常显状态，登录 OCR 期间显示提示 ([09cee77](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/09cee77c358837b62a700878f1524a1152e1a847))
* **ci:** CI 无 Electron 二进制时 keytar 校验不再失败 ([43db565](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/43db565d697413a16aa9f46ba88fc1bb5720cefd))
* **ci:** 复用产物发布时 GitCode 镜像与清单不再被跳过 ([6f3101f](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/6f3101fe9e4aa260a97d74dcb30f9d4d87d3d9fd))
* **desktop:** 继续教育按培训计划分页读全课程，进课按课程名二次校验 ([b3b7c69](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/b3b7c69d7feb7d67cea32fb2265c90aa31ff5ab8))
* **updater:** 差分基准迁出临时目录并从安装包补种，失败不再静默 ([e448b3c](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/e448b3c31ae720a74cdbf4e0586c27bdba509af0))
* **zhs:** 修复智慧树新版登录中心用户名输入框 ([86525d8](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/86525d8143577cfbe588837eeec7f16cd0b08bb0))
* **zhs:** 共享课作业答题不再把题号顶出范围，接口取数失败不再静默 ([434eda1](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/434eda13c834c3761ec2b3f7727a8b6a14de7c68))


### 📝 文档

* **platform:** 继续教育入口指向 gp.chinahrt.com，官网与 README 补充该平台 ([1b3d68d](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/1b3d68d7b5dd5d5d4ebcb7d506584bc4b36d241c))
* **readme:** 「下载与安装」移回桌面端章节 ([af29d70](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/af29d70d03e6e5e887da277bebfa1dc39b49ed55))
* **readme:** 补充蓝牙打卡功能说明，横幅副标题加入蓝牙打卡 ([dc68e1b](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/dc68e1b706575f237903a32434243f4d6e6e5f5a))

## [5.13.0](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.12.0...v5.13.0) (2026-12-08)


### ✨ 新功能

* **bluetooth:** 新增蓝牙打卡（BLE 信标广播模拟） ([dc8d895](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/dc8d895cbb463e04711b2a30f2a190a99bc5dcfc))
* **desktop:** 差分基准迁到 userData 并按版本校验，安装后留存安装包 ([b2d63a9](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/b2d63a91cebe42363c13cb9edf445c304c401d0c))
* **platform:** 接入继续教育在线学习平台（chinahrt） ([18ce853](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/18ce8532c7e7ad6888b8a3dd8122b02e99619575))


### 🐛 问题修复

* **zhs:** 共享课切节按页面类型判断当前节，避免合成点击被风控踢回首页 ([bd3f84c](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/bd3f84ca8df52a5c4d935d9322be2490b8c2fb93))

## [5.12.0](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.11.1...v5.12.0) (2026-12-05)


### ✨ 新功能

* **ai:** 接入 DeepSeek 官方联网搜索并展示搜索痕迹 ([d2fa5d6](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d2fa5d6890c85ed7eb646d7c0670bb87bb42f553))


### 🐛 问题修复

* **cx:** 重做支持联网搜索并只重答错题，批改标记识别增强 ([ad709f7](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/ad709f7ddce19308accc2949f1c5c777267d4ef2))
* **desktop:** 流光只在操作时运行并支持答题常亮，超星课程入口仅认侧边栏 ([f45d4e4](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/f45d4e4bd4a479c602f0501e9afcb628f90d4b2d))
* **zhs:** 适配新智慧课播放器与弹窗测验 ([1b5d9bb](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/1b5d9bbe68d60ab5a4dce5c52dd257008ba92032))

## [5.11.1](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.11.0...v5.11.1) (2026-12-03)


### 🐛 问题修复

* **desktop:** 移除 NSIS 自定义提示页，修复 Windows 打包失败 ([ea036a8](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/ea036a8cb17c6b6a39404989a4cd879edb5914cb))

## [5.11.0](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.10.0...v5.11.0) (2026-12-03)


### ✨ 新功能

* **automation:** 扩展与桌面端拆出实时同步通道，课程刷完立即换课 ([affb6ea](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/affb6ea2d94277b4aa8bc19b1a73554654057eb9))
* **desktop:** 自动更新改为 blockmap 块级差分 ([5fa3bc8](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/5fa3bc8bd6dc793d0b5b4504c78c409d3c6d579d))


### 🐛 问题修复

* **extension:** 图片抓取按 content-type 拦截防盗链 HTML ([a8423a4](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/a8423a48f91c94556e15907bd812efc5c549f914))

## [5.10.0](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.9.1...v5.10.0) (2026-12-01)


### ✨ 新功能

* **ai:** 题干多图合并为卡片发给 AI，并增强超星答题兜底 ([879d1b2](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/879d1b2cd346d03a363ecbe428e911cc3a99e9ca))
* **icourse:** 适配新版智慧慕课学习页（/mooc/learn） ([d401030](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d40103056bd412589dfd714b86fdcfe14082d156))

## [5.9.1](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.9.0...v5.9.1) (2026-11-28)


### 🐛 问题修复

* **ai:** 答案解析层支持带装饰的模型输出，「答案：A」「代码块」「所以选 A」不再被判失败 ([6676099](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/6676099a85ae1e7310886ecf2c305740abac477a))
* **ai:** 思考模式默认开启（正确率更高），可在「AI 答题配置」里关闭
* **ai:** 桌面端统一配置下 AI 进不了 answererWrappers，误报「没配题库」 ([c0107dd](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/c0107dd543f23f113952de85edafb314f2ec9550))
* **cx:** 新版考试页选项判定失效导致「点上了又灭」，考试不再自动交卷 ([bbf9567](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/bbf9567f533b732adf154796468186a3df1b32c2))

## [5.9.0](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.8.5...v5.9.0) (2026-11-27)


### ✨ 新功能

* **ai:** 面板实时显示 AI 思考状态，调试导出支持子 frame ([02f2257](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/02f2257fa7df713f5004bf339d840e1ce5ef18c0))
* **ai:** 题目图片改为 base64 内联，输出预算不设限 ([c29df31](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/c29df315785f6b453f030ab191301e3b5af012cc))
* **yooc:** 没配题库也能用内置题库作答，未命中立即停止 ([a7f2166](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/a7f2166562e90661deef0fadd0f505e8a87ea340))
* **zhs:** 掌握度练习全流程自动化（去提升 / 自动提交 / 未满分重做） ([4020647](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/40206472523aa0df7b2355c8b10984a084cd2831))


### 🐛 问题修复

* **config:** 桌面端管理模式改为一次性标记，面板开关按环境显隐 ([444d5d2](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/444d5d25c3961cd8b9f201642fdac515a110c8ca))

## [5.8.5](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.8.0...v5.8.5) (2026-11-25)


* 发布 5.8.5 ([a689b3e](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/a689b3e84858e9a3dfeeb8307dce10fd2b172329))


### ✨ 新功能

* **desktop:** 题库与 AI 配置改为桌面端统一维护（单向下发） ([795db26](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/795db26ac5ea2cbf74b1c7128a3dc9e5ef495337))

## [5.8.0](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.7.2...v5.8.0) (2026-11-24)


### ✨ 新功能

* **config:** 扩展支持使用桌面端统一题库与 AI 配置 ([a3388a6](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/a3388a6d826dce4fa21d8a820b3381a37bab7eeb))
* **cx:** 不及格 AI 重做 + 修正章节跳转方向 ([722a088](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/722a0883e8e7953dbc4323e541a8eb4c86bb9e5c))
* **yooc:** 新增易班优课平台与内置学生手册题库 ([b3036ad](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/b3036adc826846a9c6b9951555a16259d21bd7ad))


### 🐛 问题修复

* **cx:** 重做计划必须绑定小节，避免污染下一节造成白卷跳过 ([7379ce6](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/7379ce68761a7724e40eab8b4455bb4aa2e4a6d2))
* **cx:** 章节跳转改回平台驱动，修复共用案例题/视频弹题/通知丢失 ([edc76ed](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/edc76ed48f36266927772d123af9f42c9a82c50a))
* **desktop:** 修复光效边框在方形视口四角缺失 ([daa96fe](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/daa96fee7e51d2f5901ba1248a95b68099e54a6e))
* **main-world:** 修正沙箱构造器判定，修复页面包装原生方法导致的注入中断 ([9cd0c71](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/9cd0c7102148fc707f4bb7c376eef022f0d1b81d))

## [5.7.2](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.7.1...v5.7.2) (2026-11-20)


* **release:** 指定下一个版本为 5.7.2 ([25102d7](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/25102d7ca1c89b4ba75eace012c59f4dc1a913e0))


### ✨ 新功能

* **remote:** 按新版 Cloudflare 控制台更新固定域名配置指导 ([f0fae52](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/f0fae52a946df11fcd90964a962ecdb29fac849a))

## [5.7.1](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.7.0...v5.7.1) (2026-11-20)


### 🐛 问题修复

* **automation:** 按课程系统会话判断智慧树登录态，首页不再当作课程列表 ([e78430e](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/e78430ebc4108e4f31bc18c8c255c92dbe5571eb))
* **update:** 下载 UA 改为中性客户端标识，修复 GitCode 418 ([fee909d](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/fee909d5738f09d37c37239c1490dca2b5fe46d9))

## [5.7.0](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.6.0...v5.7.0) (2026-11-20)


### ✨ 新功能

* **remote-control:** 支持 Cloudflare 命名隧道固定域名 ([39c3045](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/39c30457e8a5e21d894db2ac95fac6fb070ae8cd))
* **worker:** 读取课程列表时显示流光提示 ([595d50f](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/595d50f3ac6490804cc28b27377928dc2913b8c9))


### 🐛 问题修复

* **automation:** 修复智慧树登录竞态，并在 OCR 期间将流光降级为纯蓝 ([b1db080](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/b1db0801b9dfcf8428b80481d205f65be6c4ca3f))
* **automation:** 学习时长按进课起算，修复流光不灭、更新重试与日志缺失 ([7f22eb5](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/7f22eb5b0aaa3ecb9ebe2c4d4418cec1b4f22ebf))
* **overlay:** 流光显示/隐藏增加淡入淡出，修复不显示与残留的边界情况 ([58e13e1](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/58e13e16504421cea7e1d7122206dcb9c9d62a38))
* **release:** Gitee 发布页创建失败不再阻断发版 ([1a61e27](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/1a61e2758c01c2b58b479f093ffd27804121b19c))
* **release:** 建 Release 前先显式确保 Gitee tag 存在 ([cadb961](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/cadb9616291d3444b15d7c6f9ac35e143dda102e))
* **release:** 清单探链对 GitCode 的 418 增加无 UA 重试 ([a6029f1](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/a6029f198643f0f205c973ba565c8476a02b21ee))


### 📝 文档

* README 徽章下方增加官网入口 ([270f51c](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/270f51c78980155ea5e690e81c0102f45a2383ce))

## [5.6.0](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.5.1...v5.6.0) (2026-11-19)


### ✨ 新功能

* **desktop-ui:** 脚本配置表单支持条件显隐、下拉字段与空态添加入口 ([e0b4031](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/e0b4031503c1905a425bdf2989dca65245348440))
* **desktop:** 同平台多门课排队依次跑，暂停后不再被自动拉起 ([4da7bba](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/4da7bba8deffd54736d33388e119d098518d5f88))
* **desktop:** 登录脚本支持条件字段与旧名别名 ([97d5515](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/97d55158721dcd7735cb4f2f751b8a955a2ba578))
* **desktop:** 自动化流光覆盖层 + 扩展刷课状态上报 ([6321db8](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/6321db80210895c0234911f3f44f9fdb28f87c37))
* **release:** 增加 Gitee 发布页（只放 GitCode 下载入口，不放附件） ([ee40e20](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/ee40e2072b0066c4a19b6271ff52b206c83d035b))
* **release:** 增加 Gitee 发布页（只放 GitCode 下载入口，不放附件） ([6dc222e](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/6dc222e774b06ac2221f9247edca858cc6ba834e))
* **scripts:** 新增讯飞智课平台学习脚本 ([c767418](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/c767418b1865c4f72f8f9b9dd6528be0e4952589))


### 🐛 问题修复

* **desktop-ui:** 每个浏览器独立保存脚本配置，补齐关闭与设置入口 ([979a7fe](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/979a7fe2f7641e15feb91d88c9764374357f762b))
* **fifedu:** 修正资源类型误判，支持网页链接，页数上报改用平台回显校准 ([805114c](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/805114c5dfbbe3d24fd34e26d55be5bed7e89f5c))
* **fifedu:** 完成判定只认「已完成」，100% 差末页的场景不再被跳过 ([1cc9d9c](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/1cc9d9c863db2091ac74bbe5776569a0338b01be))
* 修正题库连接、AI 提示、自动化指纹与远程动作通道 ([0b905e1](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/0b905e16e5a4ed0e4d535eaf7d4fbb73e3c42b92))

## [5.5.1](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.5.0...v5.5.1) (2026-11-11)


### 🐛 问题修复

* **desktop:** 恢复首次安装的目录选择页 ([66e92f8](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/66e92f8f1297e109b0d59f7223f56dac7008cf26))

## [5.5.0](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.4.0...v5.5.0) (2026-11-10)


### ✨ 新功能

* **changelog:** 更新弹窗显示可滚动的更新日志，官网构建产出 changelog.json ([8aaddae](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/8aaddae7d2ed1d69a18a1925616ea205b9cc7b03))
* **desktop:** 启用 GPU 硬件加速，连续崩溃后自动回退 ([948762d](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/948762d5036587431666d6cef5bc4237bd098a94))
* **desktop:** 完善签到、自动更新与远程控制主流程 ([91e6c72](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/91e6c727fbed18e83a788ed1f45ea9f80b359c3d))
* **desktop:** 开机自启静默启动，直接驻留托盘不弹界面 ([d58a16e](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d58a16e6430e0787ab5357596915c60d01de0a7c))
* **desktop:** 更新流程补安装进度窗、下载进度弹窗与检查更新入口 ([fe2aa7d](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/fe2aa7d0cb8c9c52443e31309bd7d8c2b3e17f07))
* **remote:** 优化远程控制台界面与交互 ([a023692](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/a023692208b5140f8dbaa69f28a027afd2b39404))
* **remote:** 手机端支持把实例固定到列表顶部 ([f9bda1f](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/f9bda1fe8f9532b5d68461c05b22f99c568f800a))
* **scripts:** 新增 GitHub/GitCode Issue 反馈入口并优化悬浮窗布局 ([63cc461](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/63cc461b7b738f0a04e70075b9f378f7e47f826a))
* **signin:** 新增超星签到助手，支持自动检测与远程签到 ([b7905c9](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/b7905c99169306abb18824c70f20ad351d8311ad))
* **signin:** 签到请求支持客户端特征伪装，并新增已签到台账去重 ([0d55bda](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/0d55bda72e93de7f320022ec802a468286f5e929))
* **website:** 接入下载量统计与同源代理，补齐 5.x 新功能 ([4e1e375](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/4e1e3759212da988be0b51f789a0a8214c392263))
* **web:** 设置页新增反馈入口与徽章横幅，重构文档页与签到/自动化界面 ([bc95b94](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/bc95b94838ddce4cbcf0f57b80b07cd48924f520))


### 🐛 问题修复

* **build:** 打包排除嵌套层级的 dist-* 目录 ([425c3bc](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/425c3bc6f420d4a45a56b298c7c071c6bbc7b07f))
* **desktop:** NSIS 静默安装结束自动拉起应用并记录安装结果 ([68ef120](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/68ef120f3581e63388e03741dbebdc0b09b1a34e))
* **desktop:** 修复开机自启写不进启动文件夹，改用 create 语义 ([afad0a9](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/afad0a9818ad6fbf3eff06306a9546c7b9ba9e8a))
* **desktop:** 加固安装进度窗口 ([ab14eec](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/ab14eec3a75a71d485aa28b8aef2070d8306bc06))
* **desktop:** 安装前清理残留安装器进程 ([15c6d21](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/15c6d212d612af51beca64cacfd9eeae198280fb))
* **desktop:** 安装时保证主进程退出，并补齐安装留痕与诊断入口 ([5ba1f6e](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/5ba1f6e5ab21803f00bec4ffec35d4a14f275e26))
* **desktop:** 应用改为普通权限，修复开机自启被系统静默跳过 ([07061d8](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/07061d8a10f49238b47d7d092dc4dbe90ca68e8b))
* **desktop:** 开机静默启动后主窗口仍会自己弹出 ([54e7c8c](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/54e7c8caedbae23060a3d3277a1acf578cd88801))
* **desktop:** 更新安装锁定目录，去掉目录页与安装模式页 ([7ebb39c](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/7ebb39c8e9627e8c3fb82a0bd0d20076d77ceaae))
* **desktop:** 每次启动强制同步内置扩展，不再按版本号跳过 ([d1ace22](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d1ace22edd94f5049033f7618b27f7d79ecd6c5d))
* **desktop:** 自动更新改为可见向导，不再回退静默安装 ([f46b60c](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/f46b60cb8fc8ffbd76465065739f39540e90c2df))
* **desktop:** 自启项命令行给 exe 路径加引号，兼容含空格的安装目录 ([1d2b40c](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/1d2b40c524724cbb1be1522d61f7b3400ebef186))
* **desktop:** 进度窗口 stdio 独立落盘，安装弹窗文案改为向导 ([2d463fa](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/2d463fa4bd03df3dc76cd170bc85fecd7ea90c46))
* **extension:** 主世界注入改用 chrome.scripting，不再依赖「允许用户脚本」开关 ([53e4b89](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/53e4b890231a10f8efa1da62ffeee7e8c4347377))
* **scripts:** U 校园页签切换与漏题补答，core 增加搜题重试 ([5c778a3](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/5c778a3491e0fb5f3937cdd44dfc3880642cf573))
* **scripts:** 修复智慧树登录与超星滑块的验证码取图失败 ([6cabf16](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/6cabf16f34758672a60eef7d244d9d9dfca503f4))
* **website:** 下载量改为直连优先、失败再走同源代理；Hero 胶囊图标固定尺寸 ([25b7543](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/25b75436025a8a15c2e6c5067b9c527185e197b5))
* **web:** 修复列表图标错位与首页无法滚动 ([d43c96a](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d43c96a8284ba751b241afef90259ba360283c9c))
* **web:** 统一官网域名为 easystudy.honghutech.eu.org ([73c6bf8](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/73c6bf8c1916a9ed313debeb386bce93c23d1848))


### 📝 文档

* **readme:** 重构 README——桌面端置顶、补充新功能、接入 shieldcn 徽章与横幅 ([f7f00eb](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/f7f00eb951c74c96348c171af9551fa959745c0d))
* **spec:** 补充 Linux OCR 纯内置分发的功能规格与任务拆解 ([c1feec2](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/c1feec2dafb9c26129b2faffe193ba047bbef153))


### ♻️ 代码重构

* **changelog:** 更新日志与清单并行拉取，弹窗不再等它 ([8e258d1](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/8e258d10fd9f9bb5878e9808d2c97e717e123c95))
* **desktop:** 开机自启只保留注册表一条通道 ([7a0f951](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/7a0f951fa71624d2c3998424eef26ad07440b771))

## [5.4.0](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.3.0...v5.4.0) (2026-11-04)


### ✨ 新功能

* **ci:** CNB 派发时随 env 下发令牌，免去 CNB 页面手工配置 ([168d39e](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/168d39e91057b7edae64d198af4205acf1b1e654))
* **ci:** GitCode 镜像改由 CNB 境内 runner 执行 ([d6db660](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d6db6601d92ab24059fb2df028a2852ed5e15db3))
* **desktop:** 脚本页拆成「定时脚本 / 用户脚本」两段，切页签回到顶部 ([e17f32b](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/e17f32b91ad8e889d1aa2fdca4096b5cac183daa))
* **desktop:** 远程台增加「自动执行」页，定时方案支持错过不补 ([d246ca8](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d246ca8b1e8eed6a7cfa2190d1bfa41faa3f83fa))
* **links:** 扩展首页与桌面端工具菜单增加官网、仓库入口 ([28fdb7b](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/28fdb7b257cfd7b87d032ddb2295bae47997cba4))
* **log:** 脚本日志加固定前缀转发到页面控制台 ([9a26bde](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/9a26bdeff2bc9d809ec9dec61f4f45b2df30c128))


### 🐛 问题修复

* **ci:** CNB 上传阶段改用 POSIX sh 语法 ([4aa4408](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/4aa4408239e00d06341ff20a3a19625078477355))
* **manifest:** 清单补齐 win32 与 linux 的 deb/rpm/AppImage ([e487aac](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/e487aac8b1a437b1aaa69fd45fdf109210b214a2))
* **mirror:** 直连排到候选源第一位 ([7a11cff](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/7a11cff8eca52ca3e25abbbb2c27def8dddea030))


### ⚡ 性能优化

* **ci:** GitCode 上传增加线路择优与进度留痕 ([5a3f770](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/5a3f77059b94b106fa7517d003480d969b73defa))
* **mirror:** 下载改为探速选源 + 分片并发 + 按速度熔断 ([b7336b7](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/b7336b7c4c7d32e93b57ff559da2683cb59b51cb))


### ♻️ 代码重构

* **ci:** 清单回写改由 GitHub 侧轮询后派发，CNB 不再持有 GitHub 令牌 ([e41d189](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/e41d18971bdd254a73b09a60fbf49e8d8a4963b8))

## [5.3.0](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.2.0...v5.3.0) (2026-11-01)


### ✨ 新功能

* **app:** 后台托盘运行与开机自启默认开启 ([6905941](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/6905941b2022520eee46ee12a916c636694cf25b))
* **ci:** 一键发版 —— CI 自动回写更新清单，桌面版本随插件版本统一 bump ([b7b61f4](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/b7b61f41f68de96a555db4477c641f2511762659))
* **desktop:** Linux OCR 纯内置分发适配与远程控制台，CI 支持全平台打包 ([01040ca](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/01040cad43eabfdb82410a64ce0f0365deb73803))
* **desktop:** mac/linux 更新改为按平台架构给直链 ([d95b928](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d95b92867ad01f8b36c87e14c11be8ac9301fe3c))
* **desktop:** 打通更新检测链路并加固就地更新 ([6546dfd](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/6546dfd025d0e51b019c569f2e45dac475ae4265))
* **desktop:** 提示更新前先探测下载源，全部不可达就不弹窗 ([58055a3](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/58055a364ac7619c743f0b9cda4dc9e727e18af0))
* **desktop:** 更新包支持 GitCode 镜像与多源回退 ([2be2714](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/2be2714333dc667ec1673ed8717e588f97a20344))
* **desktop:** 更新改为下载安装包静默覆盖安装 ([b250957](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/b2509571244f35b14eed823a9e90f8538ec7ae0e))
* **desktop:** 桌面版构建自动同步最新扩展，修复内置扩展过期 ([49c56cc](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/49c56ccf1eb53832139254eaccfe7cb0707d56d6))
* **desktop:** 自动化脚本两端统一，刷课方案与课程目录接入远程台 ([1bfd6c3](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/1bfd6c33b63e929d936f6688d3420738bb3e107a))
* **desktop:** 远程控制台前端重构、图标补齐与多网卡地址排序 ([b41e480](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/b41e480a16c4b40386166d12a9391967de36edbc))
* **quiz:** 视频弹题支持 AI 题库答题 ([#2](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/issues/2)) ([fd01e63](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/fd01e6353580892ddcc50d70de157199c0048269))
* **release:** CI 自动把发布产物同步到 GitCode ([1a236e8](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/1a236e8f0a37b4f05c2bb384b055377509cb1acc))
* **release:** GitCode 发布改走原生 Action（国内 runner），修复跨岸上传死局 ([446a7a9](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/446a7a96a06dcb56ba879825babd08f198e5099e))
* **release:** GitCode 镜像发布改为独立 workflow 硬传，放弃 GitCode 原生 Action ([e489b34](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/e489b345146459eb1f4b1d6f9f4ca27551d9b469))
* **release:** Release 说明改版——桌面端方法提前 + 动态生成下载链接表 ([fd200d5](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/fd200d59ac18f419d03c5dcd7835cdf82d65c4b7))
* **release:** 发布鸿鹄易学 5.2.0 与桌面端 3.1.0 ([ce2cf50](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/ce2cf501866b442f76df3d2215c43dac80b522b9))
* **release:** 新增本地一键同步 GitHub Release → GitCode → 清单回写 ([2fb4798](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/2fb479833bba189eef776cb092d6c48f7fd2d862))
* **release:** 清单写入默认探链，另加每日健康检查防「检测到更新却下不了包」 ([8445501](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/84455014de2a96a16771c7c85ad4bff31259d299))
* **remote:** 开发者调试端口与一键导出页面，课程抽取按真实 DOM 校准 ([45bead7](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/45bead7398316704ddc83fee09e320a4ec586460))
* **remote:** 截图支持选择标签页，默认跟随浏览器当前前台页 ([a1869e3](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/a1869e3b9163413c542b0dac66afe03f715915e9))
* **remote:** 视频播放中不再误报「长时间无输出」，改为展示播放进度 ([d596b1b](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d596b1b116adaeecb2dbaf35ebe13ea82a876e5e))
* **remote:** 远程运行登录脚本 + 手机端选课，进入课程后由刷课脚本接管 ([992de0c](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/992de0c7d25dfe50c8f1f9823b8b3757b53cf043))
* **remote:** 适配超星（课程列表在 iframe 里），进入课程改用课程名提示 ([47a3fea](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/47a3fea3a0a1dec93625295b72fcd64d223eb4eb))
* **remote:** 页面列表实时同步 + 任务进度展示 ([2a1dd27](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/2a1dd27ba9554a1db4edeb5465e491c25ee9bc34))
* **unipus:** 修复确认弹窗常驻轮询并新增量表题自动作答，版本升级至 5.1.5 ([e466e63](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/e466e630d8bca27db63f23cf0a880d595be1f487))
* 新增 Unipus 普通版课程学习与 Labsafe 平台支持，版本升级至 5.1.0 ([05ed580](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/05ed5800b1c23661bf8f2b1c6766bdc93946c8ae))
* 桌面端安装器支持自定义安装目录 ([85ef2a6](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/85ef2a6ec328407ae52543e0510796860d13caa9))


### 🐛 问题修复

* **automation:** 课程目录就绪门控，登录后不再漏掉自动选课 ([484d042](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/484d0421c76ced4dd1d117e2a37e3e19978f30ef))
* **browser:** 修复浏览器已启动但远程仍显示启动中/实例未运行/无截图 ([fea31d7](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/fea31d73cb782871e0ebe8095a0045463777e54b))
* **build:** 构建前检查输出目录是否被运行中的实例占用 ([e76f178](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/e76f178f0fdbc1c526c97ead1fa0db85f7e1afb8))
* **ci:** fsevents 改用 pnpm11 allowBuilds 语法，CI 构建绕过既有 lint 债 ([d4a5b98](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d4a5b981bb7086e75833a0ae57d25af4324ed5ae))
* **ci:** GitCode Release 已存在时也同步说明文案 ([4a3f2cb](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/4a3f2cb11c0b865b639704e23bdc8835a3301eaf))
* **ci:** GitCode 同步缺工作区文件 + 支持复用产物只重跑发布链 ([4c85ac8](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/4c85ac8be874fdb41eccaa7992cc774ade3b2503))
* **ci:** GitCode 大附件上传超时 —— 绕开 undici headersTimeout 300s 硬限制 ([4491bf5](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/4491bf58a64cfd8ce45d7646647cfd1e1e0d3da5))
* **ci:** GitCode 建 Release 时 target 回退到 main/master ([cb00e31](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/cb00e3127a10a214520d1eea4aaee3fb2902b461))
* **ci:** GitCode 托管 runner 无 node —— tar.gz 装到 HOME 免 root/xz，各步显式 PATH ([151211c](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/151211cab8316dea7322cf44fbfb0273839664a4))
* **ci:** GitCode 更新说明/删附件改走 tag 寻址，GitHub 删旧附件按 id ([70b0fef](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/70b0fefcc71126cd2daefba0ba9b223da20a1756))
* **ci:** GitCode 镜像补齐安装包同步，不再只传 zip 和扩展 ([64de373](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/64de373f11dcfc561ad3fb9081e9f6e36fa05a92))
* **ci:** mac DMG 打包失败可自愈 —— 关 Spotlight 索引 + 清理挂载卷重试 3 次 ([0d3943d](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/0d3943dbeb3b13b5b559c08ffa7aaecf2455ed8b))
* **ci:** publish-gitcode 补 actions:write 权限——gh workflow run 派发 update-manifest 403 ([a8f76cc](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/a8f76cc8ee13ef1f6b6b737f1b14f48028e75814))
* **ci:** PyInstaller 确认参数改为 --noconfirm（--yes 非合法参数） ([63a800d](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/63a800d57d69aa7c0928ba71abd0bfb5ecb2dc20))
* **ci:** 修复 build.py venv 路径拼接的运算符优先级 TypeError ([b8c992c](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/b8c992cdbe7ec76ac6bb11fb4629ade3991d21b7))
* **ci:** 修复 Release 附件上传 —— update/ 子目录被当成附件导致中断 ([41a41e3](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/41a41e335bc06309bbc0670ca11ca5891f0ad725))
* **ci:** 修复一键发版链路断裂 —— GITHUB_TOKEN 的 merge 事件不触发下游 workflow ([c1dd7b6](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/c1dd7b62d203e9c39ac7a1a29e64ba21bf30a849))
* **ci:** 冒烟滑块图改为 RGBA 透明底真实结构，修复 det 契约崩溃 ([42a671b](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/42a671b4fe65cafa78ed18bcb5319c123bfe41c4))
* **ci:** 声明忽略 fsevents 构建脚本，修复 mac CI 因 pnpm 供应链策略失败 ([30ab5b6](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/30ab5b645d4d071a4433f9d1979fb9155f098c02))
* **desktop:** arm64 AppImage 目标覆盖改走专用 npm script 修复 pnpm 参数转发失效 ([93950f7](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/93950f77c0f8aceb9a4921be6f820143810a6624))
* **desktop:** mac-x64 交叉构建失效修复，全平台 arch 参数改走专用 npm script ([6f5bba8](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/6f5bba8c0e05ea6516de821b875c9e0d9ed8f3e9))
* **desktop:** 安装目录优先取注册表记录，exe 目录仅作兜底 ([294613e](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/294613ebc5452616ff00b78671910940a2e5cb7c))
* **desktop:** 远程控制状态上报在页面节流/冻结后停更的修复 ([84fea91](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/84fea91c6601462b92b588f74fe1b375a2459092))
* **linux:** linux 块补 packageName=ASCII，修复 rpm 打包 rpmbuild 失败 ([450c808](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/450c808a55fa8a0b891ca10c36f5eb8c9be41615))
* **linux:** packageName 移至顶层 deb/rpm 目标块，过 schema 校验 ([f5a10db](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/f5a10db62ceb07551022ac0814d7e743de21f2ef))
* **quiz:** 弹题作答可靠性修复：点击回读选中态、判断题关键词兜底与 AI 提示词重写 ([67518ae](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/67518ae337066d2a747557265973c3ba3b308b5f))
* **release:** Release tag 默认跟随插件版本线 ([47211c7](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/47211c721955c4cbcb3f476042dee58059b3e973))
* **release:** 上传重试对 5xx 指数退避（1→2→4→8 分钟） ([0ce6500](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/0ce6500941421407622752764cfb8aedf76bd165))
* **release:** 下载器流生命周期加固——断连后 res 补发 data 写已销毁流导致进程崩溃 ([9a6cae1](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/9a6cae1bf0d6a4a8794d5cf8c359d3c6d18b33f3))
* **release:** 安装包统一 honghueasystudy- 前缀，清理旧命名残留附件 ([104ac87](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/104ac87c0565e1d8f10718dcdd4499bf9dc20767))
* **remote:** 「当前」标签只保留一个，大图改为冻结帧并补加载态 ([9dbd348](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/9dbd348a6f823b7d01f07336f3459fb67c7fb136))
* **remote:** 修复 saveStore 整份覆盖导致隧道开关被回滚（启动浏览器必现） ([560551e](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/560551ef78a96fd00c11bc94fbd3b694c337615b))
* **remote:** 共享课要滚到底才渲染，读取课程前自动滚动列表 ([3dbcdf9](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/3dbcdf9095c2191c430e8091a6c5a4e26c8c8a49))
* **remote:** 切标签页后不再短暂显示上一页截图 ([cb7af7d](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/cb7af7de6066248ac181fd2dcd19ff4c9e1278fe))
* **remote:** 启动完成后状态立即上报，不再闪回启动中 ([539b704](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/539b704a2a9dee30725fe10a2622ae0226e73083))
* **remote:** 当前标签页判定失效，永远显示第一页 ([c7c42de](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/c7c42de56a182b59d8f61125962af7a70c9126bb))
* **remote:** 快照含响应式代理导致 IPC 序列化失败，状态彻底停更 ([662bab7](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/662bab72420e4e9be23916afd25e6f87ab8a726c))
* **remote:** 新开标签页不被识别为当前页——采样失败不再直接排除 + 新页加成 ([f6982f7](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/f6982f7ad796857678f005ef8e193ac291046267))
* **remote:** 浏览器状态死锁、隧道自动重连、远程台品牌图与截图反馈 ([d49fc89](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d49fc89d1da2bf00f885556c5204a3cb3e946180))
* **remote:** 点击启动/关闭立即显示过渡态，不再依赖手动刷新 ([d680fd6](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d680fd63bef7f8c0f790a3645550a9a45490feec))
* **remote:** 状态上报改由主进程催报，修复浏览器已启动却一直显示启动中 ([ab0c9f6](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/ab0c9f67d32850729280d1a77ad3da5e10546455))
* **remote:** 登录成功后手机端读不到课程、电脑莫名多出 about:blank ([2898aab](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/2898aabde0909d840e76f7fce57d57281702049f))
* **remote:** 统一图标几何与描边，补齐 PWA 图标，manifest 禁缓存 ([d31609f](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d31609f28468905e3c82fa1ef23add6d62d0a237))
* **remote:** 远程控制健壮性修复（3.2.0 收尾） ([1a71780](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/1a71780b6bdcc607a410a516a31b3ae70cabaf04))
* **remote:** 隧道静默失效自愈（健康检查 + 连通性探测），开关状态以后端为准 ([fa41fd4](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/fa41fd4189af6bde720595f35af1df887efbd2d9))
* **web:** Release 入口居中并与下载卡片拉开间距 ([3cbffb3](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/3cbffb3d5446e620b23bde33592040e9d7d32a2c))
* **web:** 书签页平台卡片搜索配色跳变与过渡异常 ([e1f39cd](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/e1f39cdd911e0f641e34a23e7cbd69f5e6295b76))
* **web:** 官网版本号跟随桌面端，下载区直链 Release 资产 ([922bf74](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/922bf74b788df371d7200c6f8ed5a9fca8d54c60))
* **web:** 精简下载区文案，Release 入口下移，Linux 改用 Tux 图标 ([1007a78](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/1007a784aeb6b462ed3651b7d9e7298cc8775f0a))
* **worker:** 登录完成后页面被清成一行「浏览器初始化完成。」、导航页消失 ([5a44879](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/5a44879c4e681d4161ad127fd392d5aeee57a72e))
* 更新参考资料多模态模型名称 ([96c0fff](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/96c0fff4777b34e5a0dbbec800d75024ba87a182))
* 清理配置界面残留旧品牌字样 ([59aa9a1](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/59aa9a1065f5bb52f3ef9bba03d8e816b477a48a))
* 配置界面改用本地固定资源 ([291cc36](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/291cc3613ddc8b8f2bd8ca5b1e64889a0f2571b9))


### ⚡ 性能优化

* **ci:** GitCode 附件 4 路并发上传，附耗时日志 ([f7ad544](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/f7ad544c35d959dff4e4f9a4893e39f0874770de))


### 📝 文档

* **ci:** 修正 GitCode 镜像上传链路注释 ([245a722](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/245a7222637f436e6c74e4a6643a4ef7cd60cd58))
* **ci:** 更正兼容包步骤说明 ([e1d0544](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/e1d05442092ddd02b36f9426234ef5a75a6ea4b0))
* **desktop:** 修正探测超时的注释，说明它不影响启动速度 ([57d01e8](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/57d01e8b28148dd05ed21f7f076eb06c98723e94))
* README 支持平台补充 U校园 ([f66128f](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/f66128fcd823aad6b19ebcd6bb12707705bfa5ff))
* **release:** Release 说明改为「更新日志 + 使用方法」 ([28dbe7a](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/28dbe7a3e900970e56e35e8af85742c77bc1be16))
* 添加鸿鹄易学官网页面 ([e59fa86](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/e59fa869cd34d32c6e22934e0496491b9c34392a))
* 补充 GitHub 仓库链接 ([e3a9a1a](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/e3a9a1a46d1b62ea5f6be67146bad889901a475c))
* 补充鸿鹄易学桌面端介绍 ([fba1f50](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/fba1f501bd36eafb83c6151889996f5380e4464d))
* 调整 README 桌面端顺序与扩展包名称 ([fef03e0](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/fef03e02181b0f249133e1e722d6b95898777d84))


### ♻️ 代码重构

* **ocr:** 交付通道改为 GitHub Release 资产 + 模型对齐 win 包 + 产物瘦身 ([9ccaca9](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/9ccaca979bbb259531525d5d6f43578c2ca83e95))

## [5.2.0](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/compare/v5.1.5...v5.2.0) (2026-10-28)


* **browser:** 修复浏览器已启动但远程仍显示启动中/实例未运行/无截图 ([fea31d7](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/fea31d73cb782871e0ebe8095a0045463777e54b))
* **ci:** fsevents 改用 pnpm11 allowBuilds 语法，CI 构建绕过既有 lint 债 ([d4a5b98](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d4a5b981bb7086e75833a0ae57d25af4324ed5ae))
* **ci:** GitCode 镜像补齐安装包同步，不再只传 zip 和扩展 ([64de373](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/64de373f11dcfc561ad3fb9081e9f6e36fa05a92))
* **ci:** PyInstaller 确认参数改为 --noconfirm（--yes 非合法参数） ([63a800d](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/63a800d57d69aa7c0928ba71abd0bfb5ecb2dc20))
* **ci:** 一键发版 —— CI 自动回写更新清单，桌面版本随插件版本统一 bump ([b7b61f4](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/b7b61f41f68de96a555db4477c641f2511762659))
* **ci:** 修复 build.py venv 路径拼接的运算符优先级 TypeError ([b8c992c](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/b8c992cdbe7ec76ac6bb11fb4629ade3991d21b7))
* **ci:** 冒烟滑块图改为 RGBA 透明底真实结构，修复 det 契约崩溃 ([42a671b](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/42a671b4fe65cafa78ed18bcb5319c123bfe41c4))
* **ci:** 声明忽略 fsevents 构建脚本，修复 mac CI 因 pnpm 供应链策略失败 ([30ab5b6](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/30ab5b645d4d071a4433f9d1979fb9155f098c02))
* **ci:** 更正兼容包步骤说明 ([e1d0544](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/e1d05442092ddd02b36f9426234ef5a75a6ea4b0))
* **desktop:** arm64 AppImage 目标覆盖改走专用 npm script 修复 pnpm 参数转发失效 ([93950f7](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/93950f77c0f8aceb9a4921be6f820143810a6624))
* **desktop:** Linux OCR 纯内置分发适配与远程控制台，CI 支持全平台打包 ([01040ca](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/01040cad43eabfdb82410a64ce0f0365deb73803))
* **desktop:** mac-x64 交叉构建失效修复，全平台 arch 参数改走专用 npm script ([6f5bba8](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/6f5bba8c0e05ea6516de821b875c9e0d9ed8f3e9))
* **desktop:** mac/linux 更新改为按平台架构给直链 ([d95b928](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d95b92867ad01f8b36c87e14c11be8ac9301fe3c))
* **desktop:** 修正探测超时的注释，说明它不影响启动速度 ([57d01e8](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/57d01e8b28148dd05ed21f7f076eb06c98723e94))
* **desktop:** 安装目录优先取注册表记录，exe 目录仅作兜底 ([294613e](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/294613ebc5452616ff00b78671910940a2e5cb7c))
* **desktop:** 打通更新检测链路并加固就地更新 ([6546dfd](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/6546dfd025d0e51b019c569f2e45dac475ae4265))
* **desktop:** 提示更新前先探测下载源，全部不可达就不弹窗 ([58055a3](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/58055a364ac7619c743f0b9cda4dc9e727e18af0))
* **desktop:** 更新包支持 GitCode 镜像与多源回退 ([2be2714](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/2be2714333dc667ec1673ed8717e588f97a20344))
* **desktop:** 更新改为下载安装包静默覆盖安装 ([b250957](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/b2509571244f35b14eed823a9e90f8538ec7ae0e))
* **desktop:** 桌面版构建自动同步最新扩展，修复内置扩展过期 ([49c56cc](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/49c56ccf1eb53832139254eaccfe7cb0707d56d6))
* **desktop:** 远程控制台前端重构、图标补齐与多网卡地址排序 ([b41e480](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/b41e480a16c4b40386166d12a9391967de36edbc))
* **desktop:** 远程控制状态上报在页面节流/冻结后停更的修复 ([84fea91](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/84fea91c6601462b92b588f74fe1b375a2459092))
* **linux:** linux 块补 packageName=ASCII，修复 rpm 打包 rpmbuild 失败 ([450c808](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/450c808a55fa8a0b891ca10c36f5eb8c9be41615))
* **linux:** packageName 移至顶层 deb/rpm 目标块，过 schema 校验 ([f5a10db](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/f5a10db62ceb07551022ac0814d7e743de21f2ef))
* **ocr:** 交付通道改为 GitHub Release 资产 + 模型对齐 win 包 + 产物瘦身 ([9ccaca9](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/9ccaca979bbb259531525d5d6f43578c2ca83e95))
* **quiz:** 弹题作答可靠性修复：点击回读选中态、判断题关键词兜底与 AI 提示词重写 ([67518ae](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/67518ae337066d2a747557265973c3ba3b308b5f))
* **quiz:** 视频弹题支持 AI 题库答题 ([#2](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/issues/2)) ([fd01e63](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/fd01e6353580892ddcc50d70de157199c0048269))
* **release:** CI 自动把发布产物同步到 GitCode ([1a236e8](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/1a236e8f0a37b4f05c2bb384b055377509cb1acc))
* **release:** Release tag 默认跟随插件版本线 ([47211c7](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/47211c721955c4cbcb3f476042dee58059b3e973))
* **release:** 发布鸿鹄易学 5.2.0 与桌面端 3.1.0 ([ce2cf50](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/ce2cf501866b442f76df3d2215c43dac80b522b9))
* **release:** 清单写入默认探链，另加每日健康检查防「检测到更新却下不了包」 ([8445501](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/84455014de2a96a16771c7c85ad4bff31259d299))
* **remote:** 「当前」标签只保留一个，大图改为冻结帧并补加载态 ([9dbd348](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/9dbd348a6f823b7d01f07336f3459fb67c7fb136))
* **remote:** 修复 saveStore 整份覆盖导致隧道开关被回滚（启动浏览器必现） ([560551e](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/560551ef78a96fd00c11bc94fbd3b694c337615b))
* **remote:** 切标签页后不再短暂显示上一页截图 ([cb7af7d](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/cb7af7de6066248ac181fd2dcd19ff4c9e1278fe))
* **remote:** 启动完成后状态立即上报，不再闪回启动中 ([539b704](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/539b704a2a9dee30725fe10a2622ae0226e73083))
* **remote:** 当前标签页判定失效，永远显示第一页 ([c7c42de](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/c7c42de56a182b59d8f61125962af7a70c9126bb))
* **remote:** 快照含响应式代理导致 IPC 序列化失败，状态彻底停更 ([662bab7](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/662bab72420e4e9be23916afd25e6f87ab8a726c))
* **remote:** 截图支持选择标签页，默认跟随浏览器当前前台页 ([a1869e3](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/a1869e3b9163413c542b0dac66afe03f715915e9))
* **remote:** 浏览器状态死锁、隧道自动重连、远程台品牌图与截图反馈 ([d49fc89](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d49fc89d1da2bf00f885556c5204a3cb3e946180))
* **remote:** 点击启动/关闭立即显示过渡态，不再依赖手动刷新 ([d680fd6](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d680fd63bef7f8c0f790a3645550a9a45490feec))
* **remote:** 状态上报改由主进程催报，修复浏览器已启动却一直显示启动中 ([ab0c9f6](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/ab0c9f67d32850729280d1a77ad3da5e10546455))
* **remote:** 视频播放中不再误报「长时间无输出」，改为展示播放进度 ([d596b1b](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d596b1b116adaeecb2dbaf35ebe13ea82a876e5e))
* **remote:** 统一图标几何与描边，补齐 PWA 图标，manifest 禁缓存 ([d31609f](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/d31609f28468905e3c82fa1ef23add6d62d0a237))
* **remote:** 远程控制健壮性修复（3.2.0 收尾） ([1a71780](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/1a71780b6bdcc607a410a516a31b3ae70cabaf04))
* **remote:** 隧道静默失效自愈（健康检查 + 连通性探测），开关状态以后端为准 ([fa41fd4](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/fa41fd4189af6bde720595f35af1df887efbd2d9))
* **remote:** 页面列表实时同步 + 任务进度展示 ([2a1dd27](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/2a1dd27ba9554a1db4edeb5465e491c25ee9bc34))
* **web:** 书签页平台卡片搜索配色跳变与过渡异常 ([e1f39cd](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/commit/e1f39cdd911e0f641e34a23e7cbd69f5e6295b76))

## 4.15.3 (2026-07-01)


* **script:** 修复超星作业答题时搜题会附带“我的答案”的BUG (d314886)

## 4.15.2 (2026-07-01)


* 修复 Build 错误：dependencies are mismatched easy-us (lockfile: ^0.0.60, manifest: ^0.0.66) (939e675)

## 4.15.1 (2026-07-01)


* **core:** 修复build报错：Unnecessary escape character: \ (76f959b)
* **core:** 修复tooltip提示在移动至滑动开关圆形按钮时不显示的BUG (d43243b)

## 4.15.0 (2026-07-01)


* **all:** 优化API，分离UI层为新项目 easy-us (ecc4ff6)
* aPI Update (849cde2)
* aPI优化 (f988878)
* **build:** 修复 Workflow 无法读取本地更新日志的BUG (5054129)
* **common:** 题库缓存清空后弹窗数量文字归零 (7a1ae7d)
* **core:** 优化Playwright软件辅助底层对接，添加软件辅助点击可视化，修复元素滚动后点击错位的BUG (e5daaae)
* **core:** 优化单选题匹配算法，优先选择精确匹配项 (10c300f)
* **core:** 优化单选题匹配算法，优先选择精确匹配项 (9f5dfd2)
* **core:** 优化搜索结果的显示BUG，已搜到答案的题目显示未匹配到正确答案的BUG，以及答题进度不一致的显示BUG (2fd9a72)
* **core:** 优化答题模块算法 (545d9bc)
* **core:** 优化选项中多余冗余影响的答案匹配问题 (cbbdb7f)
* **core:** 优化题库搜索题目显示，可兼容长题目例如阅读理解上下文显示 (2e62f4c)
* **core:** 修复上个版本无法打包的BUG (089aaaf)
* **core:** 修复使用精确匹配时，脚本的多选题搜索结果会全部显示已完成的BUG (65cfc48)
* **core:** 修复判断题命中答案但无对应选项时 finish:true→finish:false，不再静默吞题 (d38f358)
* **core:** 修复单选 ABCD 兜底改用 resolvePlainAnswer，并扩展剥离 ./。，A./A、/B. 可识别 (270a54d)
* **core:** 修复单选题匹配包含算法的BUG (82b5276)
* **core:** 修复单选题答案回调内容不一致的BUG (4265263)
* **core:** 修复图片题解析错误导致的URL重复，图片重复显示等问题 (f5cc59f)
* **core:** 修复多选题包含范围算法错误的BUG (ce790f0)
* **core:** 修复多选题匹配算法索引内容不一致导致选项漏选BUG (1a86635)
* **core:** 修复已经在暂停状态，但是依然在答题的BUG (3f04e21)
* **core:** 修复新版答题算法中搜题线程参数无效的BUG，始终只有一个搜题线程在运行 (9e052f8)
* **core:** 修复窗口反复闪烁的BUG (217b5e1)
* **core:** 修复窗口隐藏/显示 快捷键无效的BUG (8002c82)
* **core:** 修复答案为圆圈数字时无法答题的BUG (676f437)
* **core:** 修复答案匹配算法选择多余选项导致错题 (7dcaeb0), closes [#222](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/issues/222)
* **core:** 修复纯答案ABCD多选题时脚本不处理的BUG (e2ffba7)
* **core:** 修复设置超出最大最小值，导致变更时，本地的值没有同步导致刷新后依然没有发生变化的BUG (0b05507)
* **core:** 修复隐藏窗口按钮无法使用的BUG (c028a8f)
* **core:** 修复题库请求时无法传递类型为0或者false的值 (6c8a26f)
* **core:** 修复题库配置 AnswererWrapper 自定义字段解析 handler 函数调用两次的BUG (1e15377)
* **core:** 全局设置中部分元素的值为空时恢复默认值 (9d539d0)
* **core:** 兼容搜题结果格式A#B#C#D解析为多选题 (0d29813)
* **core:** 删除无用的 project.studyproject  api (deb9050)
* **core:** 对移动端进行拖动面板适配 (d253f8b)
* **core:** 新增单选题多片段答案适配功能、支持单选题适配多个答案。 (ccd275b)
* **core:** 新增答案匹配算法对程序题的优化 (6498bb1)
* **core:** 新增额外菜单栏功能，新增超星额外菜单栏快捷页面跳转按钮 (c2066a0)
* **core:** 添加自定义答题器，可自定义题目类型、答题器等参数，自由度更高 (f1f7813)
* **core:** 添加软件辅助鼠标在空闲状态下执行辅助点击等功能，防止与用户抢夺控制权 (e5b3b1e)
* **core:** 答案匹配时移除标点符号保证匹配更加准确 (3f02c30)
* **icourse:** 修复中国大学MOOC无法完成富文本任务的BUG (5dc3c06)
* **scirpt:** 修复上个版本中国大学MOCC考试部分题目答题错误问题 (bcf21b3)
* **scirpt:** 修复资源库最新版链接类名改变问题 (341b37f)
* **script:** - 添加搜题结果AI标注显示 (7783cee)
* **script:** 优化 eslint 报错 (036644f)
* **script:** 优化 waitForElement API (4cf2191)
* **script:** 优化代码 (bdbcb47)
* **script:** 优化代码 (c08eece)
* **script:** 优化多选题纯答案无法解析的BUG (97d8655)
* **script:** 优化对超星视频下载错误的处理，将自动跳过错误视频 (b4f32c8)
* **script:** 优化旧版智慧树视频容易黑屏的问题 (e2535ad)
* **script:** 优化智慧树-智慧课程播放逻辑 (8ea5248)
* **script:** 优化智慧树学习提示文案 (5bc0545)
* **script:** 优化智慧树翻转课（校内课） (af04c36)
* **script:** 优化智慧树音量开始播放后没有立即调整的问题 (eff3c71)
* **script:** 优化版本更新验证，不符合版本书写规范的话向用户提示报错 (70dd13b)
* **script:** 优化职教云资源库无法答题的问题 (c94c41e)
* **script:** 优化超星TOP域查找 (826e552)
* **script:** 优化超星人脸识别检测警告 (311d8ad)
* **script:** 优化超星视频重复播放时没有重置视频进度的问题 (c167ff0)
* **script:** 优化超星跳转时间太长的问题，改成智能等待时间 (6314616)
* **script:** 优化超星闯关模式重复提示 (fd83815)
* **script:** 优化超星非整卷预览考试流畅度，添加搜索结果对于部分答页面题过程可控的菜单 (f1f9082)
* **script:** 优化超星章节测试答题时自动打开搜索结果功能 (7cc0046)
* **script:** 优化超星题库配置为空警告 (9257770)
* **script:** 优化题库配置文案和第三方连接文案 (e66d399)
* **script:** 优化题库配置的开启和关闭按钮 (b9197c6)
* **script:** 优化题库配置的开启和关闭按钮 (39b3046)
* **script:** 使用软件辅助模拟输入填空适配智慧树智慧课程掌握度填空题 (a57be37)
* **script:** 修复 '"@honghu/core"' has no exported member 'createQuestionTitleExtra'. BUG (9f06abe)
* **script:** 修复 waitForMedia 中 setInterval 内存泄漏 (ed06b88)
* **script:** 修复 waitForMedia 中 setInterval 内存泄漏 (4e03fef)
* **script:** 修复2026上学期智慧树-新智慧课程无法自动下一章的BUG (437696d)
* **script:** 修复2倍速被删除的BUG (a861685)
* **script:** 修复上个版本任务点检测不到的BUG (8bf7551)
* **script:** 修复上个版本图片链接处理导致的无法选择BUG (baaed06)
* **script:** 修复上个版本智慧树会长时间不播放的BUG (aa7c66f)
* **script:** 修复上个版本类型报错 (f472a0e)
* **script:** 修复中国大学MOOC作业答题错乱问题 (3dfcef1)
* **script:** 修复中国大学MOOC新版考试无法运行的BUG (8f0a188)
* **script:** 修复中国大学MOOC无法提交视频内测验的问题 (621c612)
* **script:** 修复中国大学MOOC无法提交讨论的BUG，优化中国大学MOOC日志显示 (5b1ab57)
* **script:** 修复中国大学MOOC视频答题和章节测试冲突的问题 (a61a8e0)
* **script:** 修复中国大学MOOC视频题目重复答题的BUG (7c6fd88)
* **script:** 修复全域名版本无法显示BUG (6d52ec4)
* **script:** 修复图片题中的图片在解析时重复出现的BUG (84c697e)
* **script:** 修复搜索时换行被删除导致，两行合并造成的文字合并，导致搜索引擎可能出现的的搜索问题 (b318c1e)
* **script:** 修复搜索结果AI标识重复出现的BUG (2857f2f)
* **script:** 修复新版智慧树无法关闭弹窗的BUG (7b356d3)
* **script:** 修复无法移动面板至边缘导致自动登录失效的BUG (a05d0a1)
* **script:** 修复智慧树-AI助教倍速无法点击的BUG (8ffa983)
* **script:** 修复智慧树-AI助教课程无法自动跳转小节和PPT的BUG (fe76e0e)
* **script:** 修复智慧树-新形态课程考完后预览界面依旧运行答题的BUG (495945b)
* **script:** 修复智慧树-新形态课程链接任务点无法跳过的BUG (51a639d)
* **script:** 修复智慧树-智慧职教无法学习文本任务点的问题，新增智慧职教已完成任务点过滤功能 (aaf7774)
* **script:** 修复智慧树-智慧课程无法自动下一章的BUG (48b8567)
* **script:** 修复智慧树-智慧课程无法自动切换下一个的BUG (b02d864)
* **script:** 修复智慧树26年上半年studywisdomh5复习模式错误的问题 (2e82a0a)
* **script:** 修复智慧树倍速失效的BUG (26a9a6d)
* **script:** 修复智慧树新形态课程（智慧课程）某些外链无法完成并跳过的BUG (d9bbd50)
* **script:** 修复智慧树校内课考试重复搜题的BUG (0e0e02c)
* **script:** 修复智慧树答题时题库缓存未正确存储的BUG (978d927)
* **script:** 修复智慧职教AI测验答题时填空功能失效的BUG (d850bea)
* **script:** 修复智慧职教AI测验答题时无法填空的BUG (edb492a)
* **script:** 修复智慧职教自定义全局倍速后导致其他脚本倍速选项也被修改的BUG (5877a6c)
* **script:** 修复智慧课程AI伴学的视频无法检测，以及掌握度只有一题的情况无法答题的BUG (8ff88f2)
* **script:** 修复添加额外菜单栏后，窗口无法正常最大化/最小化的BUG (22c45bc)
* **script:** 修复职教云PPT仅有2页时无法完成的BUG (018462f)
* **script:** 修复职教云卡在获取数据弹窗 (8acf60d)
* **script:** 修复职教云获取数据时跳转其他网页的BUG (4237698)
* **script:** 修复职教云获取数据错误的问题 (5565799)
* **script:** 修复职教云资源库，课件类型为NAN的BUG (8b8768e)
* **script:** 修复职教云资源库PPT总是会返回第一页才结束的BUG (e665f55)
* **script:** 修复职教云资源库PPT总是会返回第一页才结束的BUG (5aab29b)
* **script:** 修复职教云资源库总是无法学满进度的BUG (b06dc44)
* **script:** 修复职教云资源库无法跳过测验的问题 (34e4f38)
* **script:** 修复职教云资源库点击PPT过快的BUG (454ee5d)
* **script:** 修复职教云资源库重复下一章的BUG (b566a5c)
* **script:** 修复职教云资源库附件视频任务无法完成的BUG (e8635e5)
* **script:** 修复职教云章节列表前面有章节序号时无法读取数据的BUG (6ffd21e)
* **script:** 修复英语前缀 【True or False】 的BUG (01e1418)
* **script:** 修复请求记录开启后无法读取内容的BUG (31d2a85)
* **script:** 修复超星在章节列表页面提示已进入学习界面的BUG (9e899e8)
* **script:** 修复超星学习通没配置题库无法跳过章节测试的BUG (e27d978)
* **script:** 修复超星搜题时无法读取选项内图片链接的BUG (d57cb8f)
* **script:** 修复超星某些章节测试无法自动答题的BUG (62b0aaf)
* **script:** 修复超星视频加载失败无法重启的BUG (385d8a3)
* **script:** 修复超星视频暂停后长时间才播放的BUG (a26c03b)
* **script:** 修复超星答题时无法读取多行题目的问题 (338fbfc)
* **script:** 修复超星考试类型填空题选项搜索出现大量未知代码 (edff881)
* **script:** 修复超星自动答题时填空题选项读取到额外冗余文字的BUG：（段落格式，字号，字体） (f95f2ea)
* **script:** 修复超星英语判断题的文本BUG (5c785ab)
* **script:** 修复超星课程，章节测试偶尔出现卡死的BUG (24b499d)
* **script:** 修复超星课程进入时需要人脸识别，但是疯狂跳转新版本导致的人脸识别疯狂刷新的BUG (4fb764b)
* **script:** 修复超星路径 mooc-ans/mycourse/studentstudy 跳转新版后404的问题 (d2137ed)
* **script:** 修复超星跳转未完成任务点模式无法使用的BUG (a1ed883)
* **script:** 修复超星非预览模式题目错乱的BUG (c65d6a5)
* **script:** 修复超星章节测试多行题目第二行存在题目类型时无法解析题目的BUG (3cdfa3c)
* **script:** 修复超星默认跳转模式无法自动滚动页面到当前章节列表问题 (5600bdd)
* **script:** 修复软件开启同步后，其他非自动化辅助网页里面的脚本依然会同步的问题，造成用户以为当前页面可以使用软件辅助的错觉 (65920e2)
* **script:** 修复选择输入框中默认值匹配错误导致的超星自动保存选择'save'，但是默认值依旧是80的问题 (a2b639f)
* **script:** 修复配置多个题库其中某个超时无法答题的BUG (dd569dc), closes [#270](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/issues/270)
* **script:** 修复重新答题按钮点击后，答题完成后的一些操作依然在进行的BUG (e7148a3)
* **script:** 修复高级设置无法打开的BUG (81dbc12)
* **script:** 修改搜题超时默认时间为2分钟，最大值为3分钟 (a2a662f)
* **script:** 修改职教云资源库视频PPT跳转间隔为5秒 (32504fa)
* **script:** 修改超星版本切换文案 (b7b094e)
* **script:** 修改软件辅助启动提示 (0021b5d)
* **script:** 修改软件辅助返回字段 (270f104)
* **script:** 修改题库配置按钮文案，优化题库配置界面文案，主次分明 (3d237ea)
* **script:** 全面优化答题速度，优化存在题库缓存时无需执行搜题间隔等待，优化特定网课勾选答案时需要停顿，正常网课无需停顿的情况，极大加速了答案勾选过程。 (1ca3448)
* **script:** 兼容2025下半年超星PPT新版无法完成的问题 (cbe876e)
* **script:** 兼容26年上半年智慧树新版studywisdomh5网课更新 (cf52bf0)
* **script:** 兼容中国大学MOOC网络并发的问题，调整答题速度，修复填空题无法正常填写的问题 (ad03090)
* **script:** 兼容智慧树-AI助教课程PPT和文档功能 (7c456ed)
* **script:** 兼容职教云xls任务点自动学习 (7a3a174)
* **script:** 兼容职教云在线课程内容单独任务点连续学习功能，添加PPT翻阅速度调整选项 (9883897)
* **script:** 兼容职教云添加章节层级名字后无法获取数据的问题 (afa37cf)
* **script:** 兼容职教云资源库WAV音频任务点播放 (76a1e56)
* **script:** 兼容职教云资源库新版PPT (4919cef)
* **script:** 兼容超星整卷预览禁用后的作业和答题 (07139d7)
* **script:** 兼容超星新版连线题 (f9ebaa5)
* **script:** 兼容超星繁体字判断题适配 (a81cd57)
* **script:** 兼容超星长时阅读任务点（限制翻页时间） (ac34ba2)
* **script:** 兼容雨课堂AI学伴自动学习 (c96f4db)
* **script:** 加强智慧树作业考试自动保存警告 (7a44eb7)
* **script:** 对 TikuAdapter 做适配提示 (cf2fe10)
* **script:** 对超星复习模式文案做修改 (cabf37e)
* **script:** 对题库配置做唯一化处理 (4bc0112)
* **script:** 将超星环境调整脚本整合到内部，防止全局污染 (b8a2a20)
* **script:** 尝试修复智慧树AI学伴课程过一段时间才会播放的BUG (7c56dc9)
* **script:** 持续修复超星跳转未完成任务点模式无法使用的BUG (66a74a2)
* **script:** 支持中国大学MOOC视频内弹窗答题 (8af7ec2)
* **script:** 支持中国大学MOOC自动考试功能 (40fbfdd)
* **script:** 支持单选题中出现的判断选项，直接判定为判断题进行回答 (42de2cf)
* **script:** 支持搜索结果界面可控制答题进程功能 (98573b5)
* **script:** 支持智慧树智慧课程链接任务点 (285140f)
* **script:** 支持职教云课堂作业测试 (862aff7)
* **script:** 新增 中国大学MOOC 考试功能 (7286fa4)
* **script:** 新增【职教云】资源库作业支持 (3cf9968)
* **script:** 新增对职教云资源库的 spocjob 作业的支持 (007d39a)
* **script:** 新增对超星链接任务点，音频PPT任务点的支持，优化代码，删除视频错误检测功能。 (e90f1bb)
* **script:** 新增智慧树2025-9月份最新课程支持-新智慧课程 (4f3780a)
* **script:** 新增智慧职教 webtrn.cn 套壳网站支持，新增对30分钟学习弹窗的关闭功能 (b17a19f)
* **script:** 新增智慧职教AI课程学习和作业脚本 (27ec1fb)
* **script:** 新增超星 cugbonline.cn 域名支持 (359425a)
* **script:** 新增超星域名 xuexi365 (77d7f8f)
* **script:** 新增超星开关：自动切换未完成章节，并与复习模式区分开来 (213c32e)
* **script:** 新增雨课堂V2学习内容自动看视频、和讨论功能 (d8095b6)
* **script:** 智慧树答题时移动页面至左上角防止点击出错 (7f835c0)
* **script:** 添加ZE题库域名白名单授权 (a5bdb91)
* **script:** 添加中国大学MOOC空白页自动跳转的功能 (c562d2c)
* **script:** 添加全局快捷菜单自动注册功能 (11403f6)
* **script:** 添加最小化/切屏窗口警告功能，优化文案 (22028e4)
* **script:** 添加多个答题页面菜单自动注册功能 (b101424)
* **script:** 添加如何关闭脚本的教程提示 (4a7722d)
* **script:** 添加完成率百分比符号 (beec370)
* **script:** 添加对2025-8月份智慧树新掌握度页面进行适配 (07cab10)
* **script:** 添加对智慧树2025-9月份教学空间-AI智慧学习支持 (da9d229)
* **script:** 添加搜索结果界面题库连接失败的解决提示 (e42b682)
* **script:** 添加新版职教云自动跳转旧版功能 (55a9f1e)
* **script:** 添加智慧树-AI教学中心-题目作业自动答题功能 (2a630aa)
* **script:** 添加智慧树-新形态课程填空题和简答题的支持 (bc1bc02)
* **script:** 添加智慧树-新形态课程自动考试功能 (587a045)
* **script:** 添加智慧树2026上学期新版HIKE AI教学中心视频学习功能 (392a1a5)
* **script:** 添加智慧树作业禁止同时打开多个界面答题文案 (f1cd8cb)
* **script:** 添加智慧树倍速最高风险说明 (cffcbc9)
* **script:** 添加智慧树共享课作业开启前阅读须知功能 (7e7657b)
* **script:** 添加智慧树新智慧形态考试菜单进入菜单栏 (d9d362b)
* **script:** 添加智慧树智慧课程跳转模式选择 (822ab99)
* **script:** 添加职教云卡死提示解决方法 (05493be)
* **script:** 添加职教云资源库修复功能按钮 (898bb3b)
* **script:** 添加超星下一章切换后自动滚动到该元素的功能 (c5c0726)
* **script:** 添加超星凌晨刷课文案提示 (f17992c)
* **script:** 添加超星域名支持：jnzyjsxy.cn (a27cb49)
* **script:** 添加超星对 jxgmxy.com 域名的支持 (b75b714)
* **script:** 添加超星积分课的使用提示 (ea74563)
* **script:** 添加超星阅读界面的使用提示 (a8aa869)
* **script:** 添加超星章节测试答题时自动显示搜索结果 (967c495)
* **script:** 添加超星页面加载后自动滚动到当前任务点的功能 (16232df)
* **script:** 添加长江雨课堂手机版跳转电脑版功能 (2b455d3)
* **script:** 添加随机答题设置仅支持超星章节测试的提示 (3b9e135)
* **script:** 添加雨课堂成绩单界面进入后视频不支持提示 (fc7c2fb)
* **script:** 添加题库数量限制（10个） (65462a5)
* **script:** 添加题库连接失败解决方法 (53c01cb)
* **script:** 添加题库配置相同检测，如果相同则提示 (9acb07e)
* **script:** 移除答案匹配模式设置 (66d8e8b)
* **script:** 解决超星视频播放时出现： The play() request was interrupted by a call to pause() BUG (4791bd8)
* **script:** 解决超星部分套壳网站无法自动下一章的BUG (e8f05b6)
* **script:** 软件配置同步后添加脚本双击配置页面强制取消功能 (99948e9)
* **script:** 适配 2026 上学期智慧树-新智慧学习界面 (6f449cc)
* **script:** 适配2025-12月智慧树新智慧学习域名 (acc2c79)
* **script:** 适配智慧树-AI教学中心-智慧课程作业答题功能 (3d124af)
* **script:** 适配智慧树-智慧课程-AI学伴掌握度无法答题的问题 (ce6262f)
* **script:** 适配智慧树AI教学中心考试功能 (0decae5)
* **script:** 适配智慧树智慧课程学习和作业（包括AI助教和智慧课程），适配智慧树新版课程页面，适配智慧课程掌握度自动答题 (7cd9dfd)
* **script:** 适配超星积分课的阅读任务不会自动开始阅读的问题 (9b8ff4f)
* **script:** 降低超星倍速警告阈值为2倍速，优化倍速警告 (5aababb)
* typo (57d4077)
* 优化CI自动发布流程 (68d378f)
* 优化使用教程文案，优化开关按钮样式 (8b3d3c7)
* 优化倍速设置选项，减少不必要的选项数量 (566ff84)
* 优化支持职教云最新版页面，支持自动切换下一章（包含大章节切换） (c73a1cc)
* 优化智慧树卡巴斯基文案 (99253d6)
* 优化智慧树智慧课程视频检测，修复智慧树智慧课程检测不到任务点问题 (2f3777d)
* 优化智慧树考试提示文案 (b1e92a3)
* 优化测试用例、并且新增多个测试例子 (ec08c92)
* 优化脚本CI自动化发布流程 (0ee2537)
* 优化脚本CI自动化发布流程 (ab907ef)
* 优化超星随机答题文案，提示只有在搜不到答案的时候才使用随机答题 (3e07067)
* 优化软件同步功能 (2c1ecfc)
* 修复 4.9.51 版本题库配置解析问题 (b3d3e32)
* 修复 github workflow 运行后 release 不显示更新内容的BUG (96065e7)
* 修复 github workflow 运行后 release 不显示更新内容的BUG (addb25a)
* 修复 github workflow 运行后 release 不显示更新内容的BUG (2bacbfd)
* 修复 github workflow 运行后 release 不显示更新内容的BUG (676c7ed)
* 修复 select 选择框显示问题 (9f5b741)
* 修复CI无法显示CHANGE_LOG的问题 (ed8ac1e)
* 修复CI自动化发布流程无法识别版本号的BUG (731fd99)
* 修复ESlint代码检查报错 (7c60bc1)
* 修复上个版本无法打包的BUG (97608d8)
* 修复智慧树AI学伴掌握度界面无法自动触发答题的BUG (61b8005)
* 修复智慧职教题目图片链接被丢弃问题 (e2e205d)
* 修复智慧职教题目识别丢失img的src问题 (482ac64)
* 修复智慧职教题目识别丢失img的src问题,使用与学习通页面相同的方法 (488f467)
* 修复智慧职教题目识别丢失img的src问题,使用与学习通页面相同的方法,且考虑纯图片无法识别问题 (3a23e04)
* 修复智慧职教题目识别丢失img的src问题,使用与学习通页面相同的方法,且考虑纯图片无法识别问题 (d020954)
* 修复职教云0资源库无法下一章的BUG，兼容职教云部分PPT任务点 (69230c4)
* 修复超星答题时无法点击快速定位到题库配置界面问题 (855e8e9)
* 修改Github错误报告和功能建议界面 (9f85e3a)
* 修改脚本更新链接到教程官网的更新教程 (dd24c40)
* 修改默认答题器API名 (ff1139c)
* 删除无用API (8c8425f)
* 对全部项目的依赖进行版本锁定 (f760f6d)
* 导出 $elelment 对象，便于可修改 $modal 第二个参数 (13a1b6d)
* 尝试修复Git打包错误的BUG (30cbbbc)
* 尝试修复Git打包错误的BUG (abb6e7b)
* 持续优化脚本CI自动化发布流程 (1566c31)
* 持续优化脚本CI自动化发布流程 (63ad1b2)
* 持续优化脚本CI自动化发布流程 (8257215)
* 持续优化软件辅助安装提示 (90d9cd1)
* 持续修复 github workflow 运行后 release 不显示更新内容的BUG (ecfa203)
* 更新 easy-us API (0150b49)
* 更新API，添加新API $msg，可同时显示气泡和打印日志 (099907a)
* 添加 git workflow 输出 (467d53d)
* 添加metajs脚本元信息文件打包以便更新 (c2aba7f)
* 添加PR新流程逻辑：separate-pull-requests (a02c0d1)
* 添加智慧树-智慧课程掌握度学习提示 (908df79)
* 添加智慧树-智慧课程掌握度答题功能 (316eb6d)
* 添加答案匹配模式的测试用例 (927351f)
* 添加答题日志输出开关功能 (d041373)
* 添加超星 ccqmxx.com 域名适配支持 (79eb947)
* 添加超星自动跳转未完成任务点功能 (24927e6)
* 添加雨课堂到面板首页支持列表中 (3180fb9)
* 移除CI自动发布到NPM的步骤 (5cd0f3c)
* 超星任务点检测优化 (ce6c3ac)

## 4.14.4 (2026-06-25)


* **core:** 优化单选题匹配算法，优先选择精确匹配项 (10c300f)
* **core:** 优化单选题匹配算法，优先选择精确匹配项 (9f5dfd2)
* **script:** 修复超星考试类型填空题选项搜索出现大量未知代码 (edff881)
* 修改Github错误报告和功能建议界面 (9f85e3a)
* 添加metajs脚本元信息文件打包以便更新 (c2aba7f)

## 4.14.3 (2026-06-17)


* 修复CI无法显示CHANGE_LOG的问题 (ed8ac1e)

## 4.14.2 (2026-06-17)


### 🐛 Bug Fixes

* 移除CI自动发布到NPM的步骤 (5cd0f3c)

## 4.14.1 (2026-06-17)


### 🐛 Bug Fixes

* **core:** 修复答案匹配算法选择多余选项导致错题 (7dcaeb0), closes [#222](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/issues/222)
* **script:** 修复智慧树校内课考试重复搜题的BUG (0e0e02c)
* **script:** 修复超星非预览模式题目错乱的BUG (c65d6a5)
* **script:** 适配智慧树AI教学中心考试功能 (0decae5)
* 修复CI自动化发布流程无法识别版本号的BUG (731fd99)
* 修复ESlint代码检查报错 (7c60bc1)
* 持续优化脚本CI自动化发布流程 (1566c31)


### ⚡ Performance

* **script:** 支持单选题中出现的判断选项，直接判定为判断题进行回答 (42de2cf)
* **script:** 添加长江雨课堂手机版跳转电脑版功能 (2b455d3)
* **script:** 添加随机答题设置仅支持超星章节测试的提示 (3b9e135)
* **script:** 移除答案匹配模式设置 (66d8e8b)
* 优化CI自动发布流程 (68d378f)
* 优化使用教程文案，优化开关按钮样式 (8b3d3c7)
* 添加答案匹配模式的测试用例 (927351f)
* 添加雨课堂到面板首页支持列表中 (3180fb9)

## 4.14.0 (2026-06-11)


### Features

* **all:** 优化API，分离UI层为新项目 easy-us (ecc4ff6)
* **core:** 对移动端进行拖动面板适配 (d253f8b)
* **core:** 新增答案匹配模式选项 (aab04af)
* **core:** 新增额外菜单栏功能，新增超星额外菜单栏快捷页面跳转按钮 (c2066a0)
* **core:** 添加自定义答题器，可自定义题目类型、答题器等参数，自由度更高 (f1f7813)
* **core:** 添加软件辅助鼠标在空闲状态下执行辅助点击等功能，防止与用户抢夺控制权 (e5b3b1e)
* **script:** - 添加搜题结果AI标注显示 (7783cee)
* **script:** 优化超星章节测试答题时自动打开搜索结果功能 (7cc0046)
* **script:** 优化题库配置文案，优化超星文案，并添加运行时的反馈消息提示 (d61d3ee)
* **script:** 修复智慧树倍速失效的BUG (26a9a6d)
* **script:** 修复超星人脸验证时疯狂刷新的问题，新增超星人脸验证通知功能 (e75786c)
* **script:** 兼容职教云在线课程内容单独任务点连续学习功能，添加PPT翻阅速度调整选项 (9883897)
* **script:** 兼容超星繁体字判断题适配 (a81cd57)
* **script:** 兼容超星长时阅读任务点（限制翻页时间） (ac34ba2)
* **script:** 兼容雨课堂AI学伴自动学习 (c96f4db)
* **script:** 在拓展应用中添加鸿鹄易学全部配置的导入导出功能 (0237e88)
* **script:** 对 TikuAdapter 做适配提示 (cf2fe10)
* **script:** 对题库配置做唯一化处理 (4bc0112)
* **script:** 支持中国大学MOOC视频内弹窗答题 (8af7ec2)
* **script:** 支持中国大学MOOC自动考试功能 (40fbfdd)
* **script:** 支持搜索结果界面可控制答题进程功能 (98573b5)
* **script:** 支持智慧树智慧课程链接任务点 (285140f)
* **script:** 支持职教云课堂作业测试 (862aff7)
* **script:** 新增 $message 跨域调用功能，新增 $modal duration 参数，修复由于删除cors监听key导致的 undefined BUG (320903f)
* **script:** 新增 中国大学MOOC 考试功能 (7286fa4)
* **script:** 新增【职教云】资源库作业支持 (3cf9968)
* **script:** 新增对职教云资源库的 spocjob 作业的支持 (007d39a)
* **script:** 新增对超星链接任务点，音频PPT任务点的支持，优化代码，删除视频错误检测功能。 (e90f1bb)
* **script:** 新增新版职教云作业填空题支持 (a09dcac)
* **script:** 新增智慧树2025-9月份最新课程支持-新智慧课程 (4f3780a)
* **script:** 新增智慧职教AI课程学习和作业脚本 (27ec1fb)
* **script:** 新增职教云考试支持，txt文档查看支持 (f95e8f8)
* **script:** 新增超星 cugbonline.cn 域名支持 (359425a)
* **script:** 新增雨课堂V2学习内容自动看视频、和讨论功能 (d8095b6)
* **script:** 添加ZE题库域名白名单授权 (a5bdb91)
* **script:** 添加全局快捷菜单自动注册功能 (11403f6)
* **script:** 添加最小化/切屏窗口警告功能，优化文案 (22028e4)
* **script:** 添加对2025-8月份智慧树新掌握度页面进行适配 (07cab10)
* **script:** 添加对智慧树2025-9月份教学空间-AI智慧学习支持 (da9d229)
* **script:** 添加对智慧树自动保存答案的解释 (53f0846)
* **script:** 添加开发人员调试：显示Tab变量功能 (a779b35)
* **script:** 添加新版职教云自动跳转旧版功能 (55a9f1e)
* **script:** 添加智慧树-新形态课程自动考试功能 (587a045)
* **script:** 添加智慧树2026上学期新版HIKE AI教学中心视频学习功能 (392a1a5)
* **script:** 添加智慧职教MOOC的单行填空题支持 (5361ec4)
* **script:** 添加职教云 flv 格式支持 (08d6719)
* **script:** 添加职教云的作业考试【客观填空题】的支持 (92c5133)
* **script:** 添加超星 gdhkmooc.com 域名支持 (c63e6d6)
* **script:** 添加超星下一章切换后自动滚动到该元素的功能 (c5c0726)
* **script:** 添加超星域名支持：jnzyjsxy.cn (a27cb49)
* **script:** 添加超星完成全部任务点后重新从开头学习功能 (86454d3)
* **script:** 添加超星对 jxgmxy.com 域名的支持 (b75b714)
* **script:** 添加超星章节测试答题时自动显示搜索结果 (967c495)
* **script:** 添加超星页面加载后自动滚动到当前任务点的功能 (16232df)
* **script:** 添加题库配置相同检测，如果相同则提示 (9acb07e)
* **script:** 添加题库配置自动读取剪贴板功能 (fe19557)
* **script:** 软件配置同步后添加脚本双击配置页面强制取消功能 (99948e9)
* **script:** 适配智慧树-AI教学中心-智慧课程作业答题功能 (3d124af)
* **script:** 适配智慧树智慧课程学习和作业（包括AI助教和智慧课程），适配智慧树新版课程页面，适配智慧课程掌握度自动答题 (7cd9dfd)
* 优化支持职教云最新版页面，支持自动切换下一章（包含大章节切换） (c73a1cc)
* 新增 answer_separator 答案分隔符设置 (a742f80)
* 添加智慧树-智慧课程掌握度答题功能 (316eb6d)
* 添加超星 ccqmxx.com 域名适配支持 (79eb947)
* 添加超星自动跳转未完成任务点功能 (24927e6)


### Bug Fixes

* **build:** 修复 Workflow 无法读取本地更新日志的BUG (5054129)
* **build:** 修复全域名通用版本不带官方域名的BUG (ce042af)
* **common:** 题库缓存清空后弹窗数量文字归零 (7a1ae7d)
* **core:** 优化Playwright软件辅助底层对接，添加软件辅助点击可视化，修复元素滚动后点击错位的BUG (e5daaae)
* **core:** 优化搜索结果显示，内部算法报错依然可以显示搜索结果 (e002e3d)
* **core:** 优化搜索结果的显示BUG，已搜到答案的题目显示未匹配到正确答案的BUG，以及答题进度不一致的显示BUG (2fd9a72)
* **core:** 优化答题器算法 (d29c74c)
* **core:** 优化答题模块算法 (545d9bc)
* **core:** 优化跨域通信只在顶部页面刷新时删除临时监听变量，优化代码添加注释 (0f07dc4)
* **core:** 修复上个版本无法打包的BUG (089aaaf)
* **core:** 修复使用精确匹配时，脚本的多选题搜索结果会全部显示已完成的BUG (65cfc48)
* **core:** 修复单选题答案回调内容不一致的BUG (4265263)
* **core:** 修复图片题解析错误导致的URL重复，图片重复显示等问题 (f5cc59f)
* **core:** 修复已经在暂停状态，但是依然在答题的BUG (3f04e21)
* **core:** 修复当数字输入框是空格后无法正确读取的BUG (fa7f2d5)
* **core:** 修复新版答题器当线程为1时，无法搜题的BUG (bd2bd53)
* **core:** 修复新版答题算法中搜题线程参数无效的BUG，始终只有一个搜题线程在运行 (9e052f8)
* **core:** 修复窗口反复闪烁的BUG (217b5e1)
* **core:** 修复窗口隐藏/显示 快捷键无效的BUG (8002c82)
* **core:** 修复答案为圆圈数字时无法答题的BUG (676f437)
* **core:** 修复设置超出最大最小值，导致变更时，本地的值没有同步导致刷新后依然没有发生变化的BUG (0b05507)
* **core:** 修复隐藏窗口按钮无法使用的BUG (c028a8f)
* **core:** 修复题库请求时无法传递类型为0或者false的值 (6c8a26f)
* **core:** 修复题库配置 AnswererWrapper 自定义字段解析 handler 函数调用两次的BUG (1e15377)
* **core:** 全局设置中部分元素的值为空时恢复默认值 (9d539d0)
* **core:** 兼容搜题结果格式A#B#C#D解析为多选题 (0d29813)
* **core:** 新答题器的旧字段搜索结果显示修改 (d8511a0)
* **core:** 答案匹配时移除标点符号保证匹配更加准确 (3f02c30)
* **icourse:** 修复中国大学MOOC无法完成富文本任务的BUG (5dc3c06)
* **scirpt:** 修复上个版本中国大学MOCC考试部分题目答题错误问题 (bcf21b3)
* **scirpt:** 修复资源库最新版链接类名改变问题 (341b37f)
* **script:** 优化 eslint 报错 (036644f)
* **script:** 优化 TikuAdapter 提示 (43622ba)
* **script:** 优化代码 (bdbcb47)
* **script:** 优化代码 (c08eece)
* **script:** 优化多选题纯答案无法解析的BUG (97d8655)
* **script:** 优化对超星视频下载错误的处理，将自动跳过错误视频 (b4f32c8)
* **script:** 优化旧版智慧树视频容易黑屏的问题 (e2535ad)
* **script:** 优化智慧树-智慧课程播放逻辑 (8ea5248)
* **script:** 优化智慧树翻转课（校内课） (af04c36)
* **script:** 优化智慧树音量开始播放后没有立即调整的问题 (eff3c71)
* **script:** 优化职教云资源库无法答题的问题 (c94c41e)
* **script:** 优化超星人脸识别检测警告 (311d8ad)
* **script:** 优化超星视频重复播放时没有重置视频进度的问题 (c167ff0)
* **script:** 优化超星英文判断题的解析 (78be04e)
* **script:** 优化超星闯关模式以及解锁模式的重复进入检测算法 (b148232)
* **script:** 优化超星非整卷预览考试流畅度，添加搜索结果对于部分答页面题过程可控的菜单 (f1f9082)
* **script:** 优化超星题库配置为空警告 (9257770)
* **script:** 优化题库配置的开启和关闭按钮 (b9197c6)
* **script:** 优化题库配置的开启和关闭按钮 (39b3046)
* **script:** 使用软件辅助模拟输入填空适配智慧树智慧课程掌握度填空题 (a57be37)
* **script:** 修复 '"@honghu/core"' has no exported member 'createQuestionTitleExtra'. BUG (9f06abe)
* **script:** 修复 waitForMedia 中 setInterval 内存泄漏 (ed06b88)
* **script:** 修复 waitForMedia 中 setInterval 内存泄漏 (4e03fef)
* **script:** 修复2026上学期智慧树-新智慧课程无法自动下一章的BUG (437696d)
* **script:** 修复2倍速被删除的BUG (a861685)
* **script:** 修复上个版本任务点检测不到的BUG (8bf7551)
* **script:** 修复上个版本图片链接处理导致的无法选择BUG (baaed06)
* **script:** 修复上个版本智慧树会长时间不播放的BUG (aa7c66f)
* **script:** 修复上个版本类型报错 (f472a0e)
* **script:** 修复中国大学MOOC作业答题错乱问题 (3dfcef1)
* **script:** 修复中国大学MOOC新版考试无法运行的BUG (8f0a188)
* **script:** 修复中国大学MOOC无法提交视频内测验的问题 (621c612)
* **script:** 修复中国大学MOOC视频答题和章节测试冲突的问题 (a61a8e0)
* **script:** 修复中国大学MOOC视频题目重复答题的BUG (7c6fd88)
* **script:** 修复全域名版本无法显示BUG (6d52ec4)
* **script:** 修复图片题中的图片在解析时重复出现的BUG (84c697e)
* **script:** 修复搜索时换行被删除导致，两行合并造成的文字合并，导致搜索引擎可能出现的的搜索问题 (b318c1e)
* **script:** 修复搜索结果AI标识重复出现的BUG (2857f2f)
* **script:** 修复新版智慧树无法关闭弹窗的BUG (7b356d3)
* **script:** 修复无法移动面板至边缘导致自动登录失效的BUG (a05d0a1)
* **script:** 修复智慧树-AI助教倍速无法点击的BUG (8ffa983)
* **script:** 修复智慧树-AI助教课程无法自动跳转小节和PPT的BUG (fe76e0e)
* **script:** 修复智慧树-新形态课程链接任务点无法跳过的BUG (51a639d)
* **script:** 修复智慧树-智慧职教无法学习文本任务点的问题，新增智慧职教已完成任务点过滤功能 (aaf7774)
* **script:** 修复智慧树-智慧课程无法自动下一章的BUG (48b8567)
* **script:** 修复智慧树-智慧课程无法自动切换下一个的BUG (b02d864)
* **script:** 修复智慧树26年上半年studywisdomh5复习模式错误的问题 (2e82a0a)
* **script:** 修复智慧树新形态课程（智慧课程）某些外链无法完成并跳过的BUG (d9bbd50)
* **script:** 修复智慧树无法使用软件辅助，无法自动答题看视频的BUG (a3cdb6f)
* **script:** 修复智慧树答题时题库缓存未正确存储的BUG (978d927)
* **script:** 修复智慧职教AI测验答题时填空功能失效的BUG (d850bea)
* **script:** 修复智慧职教AI测验答题时无法填空的BUG (edb492a)
* **script:** 修复智慧职教自定义全局倍速后导致其他脚本倍速选项也被修改的BUG (5877a6c)
* **script:** 修复智慧课程AI伴学的视频无法检测，以及掌握度只有一题的情况无法答题的BUG (8ff88f2)
* **script:** 修复添加额外菜单栏后，窗口无法正常最大化/最小化的BUG (22c45bc)
* **script:** 修复职教云PPT仅有2页时无法完成的BUG (018462f)
* **script:** 修复职教云卡在获取数据弹窗 (8acf60d)
* **script:** 修复职教云获取数据时跳转其他网页的BUG (4237698)
* **script:** 修复职教云获取数据错误的问题 (5565799)
* **script:** 修复职教云资源库，课件类型为NAN的BUG (8b8768e)
* **script:** 修复职教云资源库PPT总是会返回第一页才结束的BUG (e665f55)
* **script:** 修复职教云资源库PPT总是会返回第一页才结束的BUG (5aab29b)
* **script:** 修复职教云资源库总是无法学满进度的BUG (b06dc44)
* **script:** 修复职教云资源库无法跳过测验的问题 (34e4f38)
* **script:** 修复职教云资源库点击PPT过快的BUG (454ee5d)
* **script:** 修复职教云资源库重复下一章的BUG (b566a5c)
* **script:** 修复职教云资源库附件视频任务无法完成的BUG (e8635e5)
* **script:** 修复职教云章节列表前面有章节序号时无法读取数据的BUG (6ffd21e)
* **script:** 修复英语前缀 【True or False】 的BUG (01e1418)
* **script:** 修复解除复制粘贴限制功能无效的BUG (3f560a8)
* **script:** 修复请求记录开启后无法读取内容的BUG (31d2a85)
* **script:** 修复超星在章节列表页面提示已进入学习界面的BUG (9e899e8)
* **script:** 修复超星学习通没配置题库无法跳过章节测试的BUG (e27d978)
* **script:** 修复超星搜题时无法读取选项内图片链接的BUG (d57cb8f)
* **script:** 修复超星某些章节测试无法自动答题的BUG (62b0aaf)
* **script:** 修复超星视频加载失败无法重启的BUG (385d8a3)
* **script:** 修复超星视频暂停后长时间才播放的BUG (a26c03b)
* **script:** 修复超星答题时无法读取多行题目的问题 (338fbfc)
* **script:** 修复超星自动答题时填空题选项读取到额外冗余文字的BUG：（段落格式，字号，字体） (f95f2ea)
* **script:** 修复超星英语判断题的文本BUG (5c785ab)
* **script:** 修复超星课程，章节测试偶尔出现卡死的BUG (24b499d)
* **script:** 修复超星课程进入时需要人脸识别，但是疯狂跳转新版本导致的人脸识别疯狂刷新的BUG (4fb764b)
* **script:** 修复超星路径 mooc-ans/mycourse/studentstudy 跳转新版后404的问题 (d2137ed)
* **script:** 修复超星跳转未完成任务点模式无法使用的BUG (a1ed883)
* **script:** 修复超星章节测试多行题目第二行存在题目类型时无法解析题目的BUG (3cdfa3c)
* **script:** 修复超星默认跳转模式无法自动滚动页面到当前章节列表问题 (5600bdd)
* **script:** 修复软件开启同步后，其他非自动化辅助网页里面的脚本依然会同步的问题，造成用户以为当前页面可以使用软件辅助的错觉 (65920e2)
* **script:** 修复选择输入框中默认值匹配错误导致的超星自动保存选择'save'，但是默认值依旧是80的问题 (a2b639f)
* **script:** 修复通知时间很短就消失的BUG (cda009f)
* **script:** 修复部分脚本管理器无法读取 [@connect](https://github.com/connect) 头部元数据的问题 (69cec2f)
* **script:** 修复配置多个题库其中某个超时无法答题的BUG (dd569dc), closes [#270](https://github.com/HONGHUTECHNOLOGY/honghueasystudy/issues/270)
* **script:** 修复重新答题按钮点击后，答题完成后的一些操作依然在进行的BUG (e7148a3)
* **script:** 修复高级设置无法打开的BUG (81dbc12)
* **script:** 修改TikuAdapter type 类型解析 (9aaeb7d)
* **script:** 修改职教云资源库视频PPT跳转间隔为5秒 (32504fa)
* **script:** 修改软件辅助返回字段 (270f104)
* **script:** 全面优化答题速度，优化存在题库缓存时无需执行搜题间隔等待，优化特定网课勾选答案时需要停顿，正常网课无需停顿的情况，极大加速了答案勾选过程。 (1ca3448)
* **script:** 兼容2025下半年超星PPT新版无法完成的问题 (cbe876e)
* **script:** 兼容26年上半年智慧树新版studywisdomh5网课更新 (cf52bf0)
* **script:** 兼容中国大学MOOC网络并发的问题，调整答题速度，修复填空题无法正常填写的问题 (ad03090)
* **script:** 兼容智慧树-AI助教课程PPT和文档功能 (7c456ed)
* **script:** 兼容职教云xls任务点自动学习 (7a3a174)
* **script:** 兼容职教云添加章节层级名字后无法获取数据的问题 (afa37cf)
* **script:** 兼容职教云资源库WAV音频任务点播放 (76a1e56)
* **script:** 兼容职教云资源库新版PPT (4919cef)
* **script:** 兼容超星整卷预览禁用后的作业和答题 (07139d7)
* **script:** 兼容超星新版连线题 (f9ebaa5)
* **script:** 将超星环境调整脚本整合到内部，防止全局污染 (b8a2a20)
* **script:** 尝试修复智慧树AI学伴课程过一段时间才会播放的BUG (7c56dc9)
* **script:** 持续修复超星跳转未完成任务点模式无法使用的BUG (66a74a2)
* **script:** 新增智慧职教 webtrn.cn 套壳网站支持，新增对30分钟学习弹窗的关闭功能 (b17a19f)
* **script:** 智慧树答题时移动页面至左上角防止点击出错 (7f835c0)
* **script:** 添加中国大学MOOC空白页自动跳转的功能 (c562d2c)
* **script:** 添加多版本脚本的更新模块适配 (4a7aa19)
* **script:** 添加完成率百分比符号 (beec370)
* **script:** 添加智慧树-AI教学中心-题目作业自动答题功能 (2a630aa)
* **script:** 添加智慧树倍速最高风险说明 (cffcbc9)
* **script:** 添加智慧树智慧课程跳转模式选择 (822ab99)
* **script:** 添加职教云卡死提示解决方法 (05493be)
* **script:** 添加职教云资源库修复功能按钮 (898bb3b)
* **script:** 添加超星积分课的使用提示 (ea74563)
* **script:** 添加超星英文判断题的冗余删除 (35b8f07)
* **script:** 添加雨课堂成绩单界面进入后视频不支持提示 (fc7c2fb)
* **script:** 添加题库缓存开关 (35226d3)
* **script:** 解决超星视频播放时出现： The play() request was interrupted by a call to pause() BUG (4791bd8)
* **script:** 解决超星部分套壳网站无法自动下一章的BUG (e8f05b6)
* **script:** 适配 2026 上学期智慧树-新智慧学习界面 (6f449cc)
* **script:** 适配2025-12月智慧树新智慧学习域名 (acc2c79)
* **script:** 适配智慧树-智慧课程-AI学伴掌握度无法答题的问题 (ce6262f)
* **scrpt:** 优化题库配置在软件上的域名检测 (04fba87)
* typo (57d4077)
* 优化智慧树卡巴斯基文案 (99253d6)
* 优化智慧树智慧课程视频检测，修复智慧树智慧课程检测不到任务点问题 (2f3777d)
* 优化脚本CI自动化发布流程 (0ee2537)
* 优化软件同步功能 (2c1ecfc)
* 修复 4.9.51 版本题库配置解析问题 (b3d3e32)
* 修复 github workflow 运行后 release 不显示更新内容的BUG (96065e7)
* 修复 github workflow 运行后 release 不显示更新内容的BUG (addb25a)
* 修复 github workflow 运行后 release 不显示更新内容的BUG (2bacbfd)
* 修复 github workflow 运行后 release 不显示更新内容的BUG (676c7ed)
* 修复 select 选择框显示问题 (9f5b741)
* 修复上个版本无法打包的BUG (97608d8)
* 修复智慧树AI学伴掌握度界面无法自动触发答题的BUG (61b8005)
* 修复智慧职教题目图片链接被丢弃问题 (e2e205d)
* 修复智慧职教题目识别丢失img的src问题 (482ac64)
* 修复智慧职教题目识别丢失img的src问题,使用与学习通页面相同的方法 (488f467)
* 修复智慧职教题目识别丢失img的src问题,使用与学习通页面相同的方法,且考虑纯图片无法识别问题 (3a23e04)
* 修复智慧职教题目识别丢失img的src问题,使用与学习通页面相同的方法,且考虑纯图片无法识别问题 (d020954)
* 修复职教云0资源库无法下一章的BUG，兼容职教云部分PPT任务点 (69230c4)
* 修复超星答题时无法点击快速定位到题库配置界面问题 (855e8e9)
* 修改脚本更新链接到教程官网的更新教程 (dd24c40)
* 删除无用API (8c8425f)
* 对全部项目的依赖进行版本锁定 (f760f6d)
* 导出 $elelment 对象，便于可修改 $modal 第二个参数 (13a1b6d)
* 尝试修复Git打包错误的BUG (30cbbbc)
* 尝试修复Git打包错误的BUG (abb6e7b)
* 持续优化脚本CI自动化发布流程 (63ad1b2)
* 持续优化脚本CI自动化发布流程 (8257215)
* 持续修复 github workflow 运行后 release 不显示更新内容的BUG (ecfa203)
* 更新 easy-us API (0150b49)
* 添加 git workflow 输出 (467d53d)
* 超星任务点检测优化 (ce6c3ac)


### Performance Improvements

* aPI Update (849cde2)
* aPI优化 (f988878)
* **core:** type  update (3fd3864)
* **core:** update remote-playwright-log (3578781)
* **core:** 优化 tooltip (9655442)
* **core:** 优化题库搜索题目显示，可兼容长题目例如阅读理解上下文显示 (2e62f4c)
* **script and core:** 优化软件辅助类型提示以及代码 (3394ada)
* **script:** 优化 waitForElement API (4cf2191)
* **script:** 优化智慧树学习提示文案 (5bc0545)
* **script:** 优化版本更新验证，不符合版本书写规范的话向用户提示报错 (70dd13b)
* **script:** 优化超星跳转时间太长的问题，改成智能等待时间 (6314616)
* **script:** 优化超星闯关模式重复提示 (fd83815)
* **script:** 优化题库配置文案和第三方连接文案 (e66d399)
* **script:** 修复中国大学MOOC无法提交讨论的BUG，优化中国大学MOOC日志显示 (5b1ab57)
* **script:** 修改搜题超时默认时间为2分钟，最大值为3分钟 (a2a662f)
* **script:** 修改软件辅助启动提示 (0021b5d)
* **script:** 修改题库配置按钮文案，优化题库配置界面文案，主次分明 (3d237ea)
* **script:** 加强智慧树作业考试自动保存警告 (7a44eb7)
* **script:** 添加 TikuAdapter 解析器说明 (d200b22)
* **script:** 添加 TikuAdapter 配置域名白名单提示 (24d8026)
* **script:** 添加多个答题页面菜单自动注册功能 (b101424)
* **script:** 添加如何关闭脚本的教程提示 (4a7722d)
* **script:** 添加搜索结果界面题库连接失败的解决提示 (e42b682)
* **script:** 添加智慧树作业禁止同时打开多个界面答题文案 (f1cd8cb)
* **script:** 添加智慧树共享课作业开启前阅读须知功能 (7e7657b)
* **script:** 添加智慧树新智慧形态考试菜单进入菜单栏 (d9d362b)
* **script:** 添加更多的倍速选项 (adf7e3d)
* **script:** 添加超星凌晨刷课文案提示 (f17992c)
* **script:** 添加超星阅读界面的使用提示 (a8aa869)
* **script:** 添加题库停用状态的开启提示 (8e6aaed)
* **script:** 添加题库数量限制（10个） (65462a5)
* **script:** 添加题库连接失败解决方法 (53c01cb)
* **script:** 简化 $console 生成的堆栈信息，减少存储量 (2669525)
* **script:** 适配超星积分课的阅读任务不会自动开始阅读的问题 (9b8ff4f)
* **script:** 降低超星倍速警告阈值为2倍速，优化倍速警告 (5aababb)
* 优化倍速设置选项，减少不必要的选项数量 (566ff84)
* 优化智慧树考试提示文案 (b1e92a3)
* 优化脚本CI自动化发布流程 (ab907ef)
* 优化超星随机答题文案，提示只有在搜不到答案的时候才使用随机答题 (3e07067)
* 持续优化软件辅助安装提示 (90d9cd1)
* 更新API，添加新API $msg，可同时显示气泡和打印日志 (099907a)
* 添加智慧树-智慧课程掌握度学习提示 (908df79)
* 添加答题日志输出开关功能 (d041373)
