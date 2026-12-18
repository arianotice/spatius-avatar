# 圣诞礼物售后部 · Spectrum 迁移交付

更新日期：2026 年 12 月 12 日。

稳定入口：https://spatius-christmas-returns-demo.vercel.app/

Vercel 项目仍为 `vibecoding-b10c/spatius-christmas-returns`。当前部署：`dpl_4inu6mse9PhVZXwjQFZ6WV9gWuzH`。原来提供的历史部署地址目前返回 404，请使用上述稳定入口。

## 当前可以体验什么

- 原来的银发、圣诞帽、圣诞服饰人物已重新生成 Spectrum 数字人，人物 ID：`64ca9915-818d-48d0-9f78-008431c7c3ab`。
- 网页默认显示真实的 Spectrum 3D 人物与待机动画。首次加载需要下载模型，请使用开启 WebGPU 的桌面 Chrome 或 Edge。
- Story preview 保留退 flag 的故事、包装问答、清单、PNG 小票下载和分享。这个模式明确标识为脚本与静态肖像，不能当作真实对话验收。
- 按用户最后选择，**暂不升级 ElevenLabs，保留已完成部分**。网页明确显示实时语音暂停，`VOICE_ENABLED=0`，创建会话的 API 返回 503，不会为访客启动付费语音房间。

## 已完成的验证

- 前端 TypeScript/Vite 构建通过；12 项服务端测试通过。
- 浏览器实测新人物首帧成功；旧公开 alpha SDK 的新字段兼容问题已改用指南推荐的算法版运行时解决。
- 真实 Spectrum + LiveKit 测试收到一条远端音轨、842 个音频帧和一个动作视频轨道，音频峰值约 0.583；测试房间清理成功。该项使用合成测试音频，不是真人对话。
- 故事模式的包装问答、收尾和 PNG 小票下载已在 Vercel 预览版验证。
- 源码包及网页产物已检查，未包含本项目的长期密钥。

## 实时对话为何尚未开放

已创建并配置私有 ElevenLabs Agent `agent_2001m9mxyqe5fv0baptncmbj27sx`，使用现有 Eric 男声，保存圣诞售后角色设定、英文开场和中文回应规则，发布主分支，并创建只允许 ElevenAgents 的专用 Key。

但 ElevenLabs 自己的预览页明确返回：`account_restricted`，要求升级当前 Free 工作区后才能开始对话。该账号没有其他可用工作区。用户已选择暂不升级。

因此，真人麦克风对话、真实问答期间的口型同步、打断恢复、明确的同意点头均未完成验收；Spectrum 人物也尚未增加专门的点头动作。不能将本次交付称为“人人可实时对话”的完整版本。

## 后续继续的位置

工程在本文件所在的 app 目录。Vercel 从 `main.py` 加载 `server/spectrum_server.py`；真实语音桥接代码为 `server/elevenlabs_voice.py`；前端为 `client/src/utils/spectrumSession.ts`。

算法版 Web SDK 与配套资源已固定在 `client/public/vendor/spectrum`，来源及版本见其 `PROVENANCE.md`。该运行时是从指南推荐体验台交付的客户端中提取的 SDK/RTC 定义，不包含该体验台的登录、页面逻辑或语音后端。

服务器配置在本地忽略文件 `server/.env.spectrum` 及该 Vercel 项目的服务端环境变量中；压缩包不包含真实配置。可参考无密钥的 `server/.env.spectrum.example`。

继续开放实时对话时，先解除 ElevenLabs 的账号限制，并确认其 Agent 可产生有声回复，再设置 `VOICE_ENABLED=1`、重新部署，运行 `voice-check.html` 并用麦克风实测。仅修改开关不会解除上游账号限制。升级账号属于用户自行决定的付费操作。
