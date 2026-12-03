# DeepSeek 价格快照

`deepseek-candidate.json` 是根据公开官方中文价格页记录的**未确认候选**，不含 `review`，不能直接启动真实调用。费率单位为人民币 / 百万 tokens，使用高峰价。它不会自动刷新，也不会自动延长有效期。

每次需要更新时：

1. 人工打开 <https://api-docs.deepseek.com/zh-cn/quick_start/pricing/>，核对所用模型名称、上下文/输出上限、CNY 高峰输入/缓存命中/输出费率。官方 `1M` / `384K` 在本快照中分别为 `1048576` / `393216`；真实启动还会与 `/models` 返回的精确容量逐项匹配，不符即拒绝。
2. 另存候选 JSON，填写实际核对时的 UTC `capturedAt`、唯一 `version` 和 `expiresAt`。有效期最多从 capturedAt 起 24 小时；不得只把旧快照的到期日向后改。
3. 完成核对后显式导入（导入脚本不访问网络、Key 或模型）：

   ```sh
   npm run build
   mkdir -p .runtime
   node scripts/import-deepseek-prices.mjs --input examples/pricing/deepseek-candidate.json --output .runtime/deepseek-prices-reviewed.json --confirm-reviewed
   ```

   导入记录 `review.method=explicit-cli` 与确认时间，保留原始 capture / expiry / 费率；拒绝覆盖已有输出，历史快照因此可以保留。`--confirm-reviewed` 是操作者对实际完成核对的声明，并非系统验证了官方页面或执行了人工审核。

4. 后续获得付费调用授权时，启动命令增加 `--price-snapshot .runtime/deepseek-prices-reviewed.json`，同时保留 `--allow-paid --budget-cny ... --max-calls ...`。导入价格不构成付费授权。

快照在真实启动读取凭据之前校验。运行时也重新检查有效期、来源、币种、费率与容量及预留上界的一致性；本次会话授权不会超过价格有效期。价格有效期是本地重新核对策略，不保证官方在这段时间不调整价格。系统不调用收费 Search / Fetch API，预算只包含现有模型 token 调用。
