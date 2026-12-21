# testgen 接口说明

testgen 把每天一套练习题存进网站，题型支持 **选择（choice）、填空（fill）、翻译（translate）、写作（writing）**。
题目由每日任务生成后上传，网站负责展示、作答和客观题判分；学习者的作答不上传、不入库。

## 鉴权

| 接口 | 鉴权方式 |
| --- | --- |
| `POST /api/tools/testgen/ingest` | 专用发布令牌 `SPEAKING_INGEST_TOKEN`（与口语练习每日上传共用），无需网站口令 |
| `GET /api/tools/testgen/list`、`GET /api/tools/testgen/{date}`、`DELETE /api/tools/testgen/{date}` | 网站访问口令 cookie（登录态） |

发布令牌通过以下任一请求头传递：

```
Authorization: Bearer <SPEAKING_INGEST_TOKEN>
X-Speaking-Token: <SPEAKING_INGEST_TOKEN>
```

`.env` 未配置 `SPEAKING_INGEST_TOKEN` 时，ingest 返回 `503`；令牌错误或缺失返回 `401`。

## 1. 上传每日题集

```
POST /api/tools/testgen/ingest
Content-Type: application/json
```

请求体：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `date` | string | 否 | `YYYY-MM-DD`；省略时取服务器当天 |
| `title` | string | 否 | 题集标题；省略时为 `YYYY-MM-DD 每日练习` |
| `questions` | array | 是 | 1–100 道题 |

每道题：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `type` | string | `choice` / `fill` / `translate` / `writing` |
| `prompt` | string | 题干，必填 |
| `options` | string[] | 仅 `choice` 需要，至少 2 项 |
| `answer` | string | 标准答案；`choice` 时必须与某个 `option` 完全相同 |
| `hint` | string | 解析/提示，可选，提交后显示 |

同一 `date` 重复上传会**替换**该日全部题目，不会产生重复题集。

示例：

```bash
curl -X POST https://<host>/api/tools/testgen/ingest \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $SPEAKING_INGEST_TOKEN" \
  -d '{
    "date": "2026-12-21",
    "title": "Leçon 12",
    "questions": [
      {"type":"choice","prompt":"Il ___ à Paris.","options":["habite","habiter"],"answer":"habite"},
      {"type":"fill","prompt":"Je ___ (aller) au marché.","answer":"vais","hint":"verbe aller"},
      {"type":"translate","prompt":"他每天学法语。","answer":"Il étudie le français chaque jour."},
      {"type":"writing","prompt":"Décrivez votre journée.","answer":""}
    ]
  }'
```

成功返回：

```json
{"date": "2026-12-21", "count": 4}
```

## 2. 列出题集

```
GET /api/tools/testgen/list
```

返回最近 60 套，按日期倒序：

```json
{"sets": [{"date": "2026-12-21", "title": "Leçon 12", "count": 4}]}
```

## 3. 读取一套题

```
GET /api/tools/testgen/{date}
GET /api/tools/testgen/{date}?with_keys=1
```

默认**不返回** `answer`，供 learners 作答；带 `with_keys=1` 时返回答案，用于核对或调试。

```json
{
  "date": "2026-12-21",
  "title": "Leçon 12",
  "questions": [
    {"id":1,"type":"choice","prompt":"Il ___ à Paris.","options":["habite","habiter"],"hint":""},
    {"id":2,"type":"fill","prompt":"Je ___ (aller) au marché.","options":[],"hint":"verbe aller"}
  ]
}
```

## 4. 删除题集

```
DELETE /api/tools/testgen/{date}
```

同时删除该日全部题目，返回 `{"ok": true}`；日期不存在返回 `404`。

## 判分规则

- `choice`：按所选选项文本与 `answer` 比较，忽略首尾空格与大小写。
- `fill` / `translate`：去首尾空格、合并空白、忽略大小写与末尾标点后比较。
- `writing`：不自动判分，提交后显示参考答案，由学习者自评。

## 错误码

| 状态码 | 含义 |
| --- | --- |
| 400 | 参数错误（日期格式、题型非法、选择题答案不在选项中、题目数为 0 或超过 100） |
| 401 | 发布令牌无效，或网站登录态失效 |
| 404 | 题集不存在 |
| 503 | 服务器未配置 `SPEAKING_INGEST_TOKEN` |
