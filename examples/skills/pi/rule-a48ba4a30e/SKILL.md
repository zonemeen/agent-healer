---
name: rule-a48ba4a30e
description: 查询面向客户的服务端口
trigger: ["对外", "公网", "外部访问", "公开端口"]
---

查询客户访问服务的端口时，先用 read 读取 deploy/ingress.json，以其中的对外映射为准。只查询内部监听端口时沿用服务配置。
