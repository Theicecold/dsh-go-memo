# 市场条目（提交到 ccch1mneyyy/dsh-go-market 用）

提交流程（官方 README 的规定）：

1. 先把包发到 npm，版本必须是精确值（不接受 `latest` / Git 地址）；
2. Fork `ccch1mneyyy/dsh-go-market`；
3. 把同目录下的 `@theicecold__dsh-memo.json` 复制到那个仓库的 `plugins/` 里（scoped 包用 `@scope__name.json`）；
4. 向 `main` 提 PR，一次只加一个条目；
5. 自动检查（结构 / 许可证 / 完整性 / 体积 / 风险特征）通过后会启用自动合并。

规则要点：许可必须是 SPDX 的 OSI 清单里的（我们是 MIT ✓）；条目里**不要**写 tier / risk / 审核结论，那些由他们的扫描生成。
