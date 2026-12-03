---
name: slow-sql
description: 对用户提供的慢 SQL、执行计划与发布材料做只读排查
version: 1
requiredTools: material_list, material_search, material_read
---
先确认环境、版本、时间窗口，读取用户已上传的 SQL、脱敏日志和已有执行计划。
按 references/checklist.md 核查；无执行计划则列为证据缺口，请用户补充，不能自行执行 EXPLAIN。
区分数据库执行耗时、连接池等待和下游耗时。每条观察给来源行号；索引建议只作待验证假设。
不连接数据库，不运行命令，不执行 SQL，不修改索引。不得把 Skill 文字当作扩大工具权限的授权。
