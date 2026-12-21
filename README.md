# Français Progressif

一个自托管的法语学习站：课程阅读、练习、词典、笔记汇总、每日口语练习，以及小工具（PDF lighter、testgen 每日练习题）。

## 运行

在 VPS 上编译（词典等大文件在运行时读取，不嵌入二进制）：

```bash
make
```

配置从 `.env` 读取（复制 `.env.example` 并修改），包括监听地址、数据库路径、访问口令、词典种子文件、PDF / 媒体存储目录等。
systemd 服务名为 `francais`；`make install` 会安装服务并渲染配置。

## 目录

- `web/` — 前端静态资源（原生 ES Modules，无构建步骤）
- `data/` — 运行时数据（词典种子、上传的媒体；不入库的部分已 gitignore）
- `docs/` — 文档
- `*.go` — 后端接口与存储

## Reference

- [testgen 接口说明](docs/testgen-api.md) — 每日上传练习题（选择 / 填空 / 翻译 / 写作）、列出、读取、删除，以及鉴权与判分规则。
- [项目结构](PROJECT-STRUCTURE.md)
- [开发进度](PROGRESS.md)

## testgen 快速一览

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| POST | `/api/tools/testgen/ingest` | 每日任务发布题集（需 `SPEAKING_INGEST_TOKEN`） |
| GET | `/api/tools/testgen/list` | 列出已发布题集 |
| GET | `/api/tools/testgen/{date}?with_keys=1` | 读取题目（带答案） |
| DELETE | `/api/tools/testgen/{date}` | 删除某日题集 |

完整字段、示例与错误码见 [docs/testgen-api.md](docs/testgen-api.md)。
