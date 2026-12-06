# AIScale Cloud

新一代 AI 称重机的 PostgreSQL 接入服务。首轮覆盖站点、用户和设备建档，以及完整称重记录的认证接收、照片持久化和幂等回执。产品字段和业务边界见[产品设计](../../AI称重机产品需求与系统设计.md)。

## 文档存放

本项目的 Markdown 文档统一放在 `aiscale-cloud/docs/`，新增文档也放在此目录。本文中的命令默认在 `aiscale-cloud/` 项目根目录执行。

## 项目目录

| 目录 | 内容 |
|---|---|
| `src/` | Node.js 服务、接口与数据访问 |
| `preview/` | 管理台 HTML、样式和图标 |
| `classifier/` | Python 分类进程和模型结构 |
| `config/` | 桶型和垃圾类型配置 |
| `migrations/` | PostgreSQL 迁移 |
| `test/` | 集成测试 |
| `docs/` | 项目说明和样式规范 |
| `docker/` | 容器构建、Compose 和 Nginx 配置 |

部署到服务器参见 [Docker 部署](Docker部署.md)。

## 本地或隔离测试环境

准备 Node.js 和一个空 PostgreSQL 库。通过环境注入 `DATABASE_URL`，然后执行：

```sh
npm ci
npm run migrate
node src/provision-device.js test-station test-user test-device 50000
npm start
```

建档命令在成功时仅输出一次随机设备凭证。数据库只保存摘要，部署时将原始凭证存入 Edge 的受保护配置。重复设备 ID 会失败。数值参数是设备允许上传的最高毛重，单位为克，示例值供测试环境使用。

默认监听 `127.0.0.1:8080`。健康检查为 `GET /healthz`。跨网络联调前配置 HTTPS 反向代理、访问范围及上传限流。应用与迁移使用不同的数据库权限，生产凭证由部署环境提供。

## 事件接口

`POST /api/v2/weighing-events` 接收 Bearer 设备凭证及 multipart 的两个部分：

- `metadata` 为 JSON 文本字段。使用 `schema_version=2`，时间为 UTC ISO 8601，`identity_mode` 为 `online` 或 `offline`。
- `image` 为 `image/jpeg` 文件。Edge 发送前将 JPEG 控制在 500,000 字节以内。服务端接收上限为 2 MiB，解码限制为 12 MP。元数据填写实际上传 JPEG 的字节长度和十六进制小写 SHA-256。

首次提交返回 201，同事件同内容复发返回 200，回执含 `event_id`、`record_id`、`received_at` 和 `status=committed`。同键异内容返回 409。鉴权失效返回 401，设备与站点声明冲突返回 403。请求格式错误返回 400，过大返回 413，内容非法返回 422，临时服务异常返回 503。

设备与站点归属以认证结果为准。照片和事件在同一事务提交。照片存于 PostgreSQL 证据表，当前接入服务仅开放提交与健康检查。二维码和 NFC 凭证解析、授权查询及图片查看、审计和运维界面属于后续实现。Edge SQLite 与 v2 已通过模拟事件联调。

## 验证

```sh
TEST_DATABASE_URL="$DATABASE_URL" npm test
```

使用独立测试库或具有创建和删除测试 schema 权限的实例。测试覆盖并发幂等、内容冲突、跨站点提交拒绝、无效凭证、图片摘要及格式校验和事务回滚。


要同时运行跨进程的 Edge 闭环测试，先编译 Edge，再指定二进制：

```sh
make -C ../aiscale-edge all
TEST_DATABASE_URL="$DATABASE_URL" AISCALE_EDGE_BINARY="$PWD/../aiscale-edge/build/aiscale-edge" npm test
```

测试使用生成的 JPEG 和两笔同一用户事件。在云端收到请求之前中断连接，验证本地两笔仍待传。再将上传转发到真实 v2 服务，在提交后关闭连接而丢弃回执。重启命令进程并重传后，核对两笔都已同步、首笔保持原记录 ID、称重时间及照片一致。独立 SQLite 队列再次发送首笔，云端仍仅保留一条对应记录。

## 本地管理台预览

数据库迁移后，执行 `AISCALE_PREVIEW=1 npm start`，打开 `http://127.0.0.1:8080/`。设备管理读取注册表与最近心跳，称重历史读取 PostgreSQL 最近 100 笔记录，支持按设备编码与时间筛选及查看照片。旧入口 `/preview/` 自动返回首页。

## 管理台样式标准

后续云端页面统一使用 [AIScale 管理台 UI 样式标准](AIScale管理台UI样式标准.md)。

### 设备认证心跳

执行数据库迁移后，设备可使用自己的 Bearer 凭证 POST 到 `/api/v2/device/heartbeat`，请求体为空。服务端依据有效凭证更新该设备的 `last_seen_at`，返回设备编码和服务器时间。无效或已停用凭证返回 401。工厂编号存放在板上用户配置目录的 `aiscale-edge/device-id`。本地联调可使用 SSH 回环端口转发，部署公网时使用 HTTPS。

本机管理台在回环地址开放管理操作。设备名称、二维码和卡片登记、用户档案、设备绑定与解绑使用 PostgreSQL。写请求要求同源 JSON。称重历史按名称、编号和时间在数据库筛选后返回最新 100 条。用户登录与访问范围见下方「管理账户与数据权限」。

设备编码由出厂注册确定。设备管理可编辑名称、选择一个归属用户或取消归属，也可勾选多台设备一次分配。一次分配在同一事务内替换所选设备的用户关系。用户管理只展示归属设备。

### 管理账户与数据权限
迁移 004 后，在本机首次打开管理台，设置唯一全局管理员的账户及密码。数据库唯一索引限制管理员数量。新增普通账户名限 1–128 位英文字母或数字，可纯字母、纯数字或混合。普通账户由管理员创建或重置密码（12–128 个字符），旧档案需先设置密码。密码使用随机盐和 scrypt 保存。会话以 HttpOnly、SameSite=Strict Cookie 维护，有效期 8 小时，重置密码撤销该账户会话。

管理员在设备管理分配设备；普通账户至少绑定一台设备才能登录。设备列表、称重列表、证据照片及详情均按当前绑定查询。普通用户可登记二维码，必选所属设备并填写使用人，只能查看自己登记且设备仍归自己的码。旧二维码没有归属信息时只对管理员可见。此处完成云端登记，现场核码需要 Edge 调用相应核验接口。设备心跳与上传继续使用独立设备凭证。

### 二维码签发、下载与核验
迁移 005 保留旧码及已有设备关系。服务端为新码生成 32 字节随机令牌，列表、下载地址和文件名仅使用与令牌独立的管理编号。PNG 通过已登录的管理台下载，编码库 qrcode 随 npm ci 安装，运行时由当前 Node 进程本地绘制。图片本身是可复制的凭证。
一个码可对应多台秤和一名使用人。编辑使用人或设备、启禁状态均对同一图片生效。设备使用自己的 Bearer 凭证 POST /api/v2/device/verify-qr，JSON 请求体包含扫码得到的 code，成功返回 person；停用、设备不匹配或签发人已失去该设备权限时返回 403。此接口供 Edge 在线核验。

### 办公室登记卡片
管理员打开「刷卡管理 → 登记卡片」，用 USB 键盘输出模式读卡器刷卡。卡号按文本保存，保留大小写和前导零。读卡器发送回车后焦点进入使用人字段。填写姓名、选择一台或多台适用设备后保存。重读只清空卡号。登记端和现场读卡器须使用相同的卡号格式。设备可用独立凭证向 POST /api/v2/device/verify-card 提交 JSON 字段 code，匹配当前启用的卡和适用设备时返回 person。现场输入须先区分二维码与刷卡事件。

称重历史支持按人员编号或上传时的姓名（v2 元数据可选 person_name）、设备和时间组合查询。「实拍图」展示原始 JPEG，并附记录和事件编号。
weight_g 为传感器毛重。在 [桶型配置字典](../config/bin-types.js) 中维护 EN 840 桶型对应的皮重（正整数克）。当前采用两款带盖带轮整桶的标称重量均值估算，计算出的净重也是估算值。现场无盖带轮空桶实称后替换，无可用皮重时填 null。修改后运行 npm run migrate，同步数据库供识别结果处理使用。已计算的历史记录保留原皮重快照。受信任的视觉识别程序得到桶型后可调用 applyBinResult，或运行 node src/apply-bin-result.js RECORD_UUID PHOTO_SHA256 BIN_TYPE，使用云端连接配置 DATABASE_URL。成功时保存该笔皮重快照，并计算净重。已有记录在识别成功前保留空皮重和净重。部署需另配分类模型。

称重历史的垃圾类型使用[后台配置字典](../config/waste-types.js)，维护识别代码和中英文名称。执行 `npm run migrate` 同步代码到数据库。受信任的识别程序可运行 `node src/apply-waste-result.js RECORD_UUID PHOTO_SHA256 MATERIAL`，将对应照片的主要物料写入记录。未识别或并列时保留空值，页面显示“待识别”。垃圾类型独立于桶型与皮重。

称重历史的“纠正”支持管理员或绑定该设备的账户修改桶容量及垃圾类型。修改容量时按当前桶型字典重取皮重并重算净重；只改垃圾类型时保留该笔皮重快照。修改前后值、操作人及时间保存在 weighing_corrections。

称重历史按事件元数据 weighed_offset_minutes（设备现场相对 UTC 的分钟偏移）显示现场时间；缺少偏移的历史记录显示 UTC。筛选框使用浏览器时区。实拍图列按需加载缩略显示，点击查看原图。

### 异步垃圾识别

垃圾类型支持玻璃、纸、塑料三分类权重，以及额外包含金属的四分类权重。三分类权重保留四维输出时，只在标签编码器对应的前三个输出中选取结果。两类权重都要求桶容量标签为 120L、240L、660L。

先执行 `npm run migrate`，再启动服务。新称重记录、实拍图及 classification_jobs 任务同事务提交。云平台启动一个 CPU 子进程，使用 sofeware/model/.venv/bin/python（可用 AISCALE_CLASSIFIER_PYTHON 指定），依赖 torch、torchvision、Pillow、scikit-learn 和 psycopg[binary]。模型架构对应 warlockor/trasn_classifier 提交 03f218a。

把来自受信任训练环境的正式 best_trash_classifier.pth 放入 sofeware/model/，也可通过 AISCALE_CLASSIFIER_WEIGHTS 指定。训练检查点含序列化的 sklearn 对象，仅通过本地管理路径配置。工作进程每五秒检查文件变化；权重未提供或不兼容时显示“模型未就绪”，任务保留。识别采用 224×224 RGB 实拍图和以 kg 为单位的毛重，按训练集统计量归一化。分类结果、权重 SHA-256 和人工纠正记录分别保存；已填写字段优先。预测皮重大于毛重时仅记录桶容量，净重留空。旧历史不自动回填。单张推理异常最多尝试三次，服务重启可继续未完成的任务。
