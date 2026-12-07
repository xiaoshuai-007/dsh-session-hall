# 发版流程

这个仓库没有构建步骤：`index.js`、`client.js`、`locale/*.json` 就是发布物。发版只有三步：改版本号 → 推到 GitHub → 发到 npm。

## 1. 改版本号

```sh
# package.json 里的 version，例如 0.1.0 -> 0.1.1
```

同一个版本号不能发第二次，npm 会返回 `403` 或 `409`。

## 2. 推到 GitHub

```sh
git add -A
git commit -m "0.1.1: 一句话说明改了什么"
git tag v0.1.1
git push origin main --tags
```

## 3. 发到 npm

需要一个 **granular access token**，因为 npm 2025 年 11 月后只支持这种：

1. 打开 <https://www.npmjs.com/settings/~/tokens/granular-access-tokens/new>
2. Token name 随便，勾 **Bypass two-factor authentication (2FA)**
3. Permissions 选 **Read and write (publish and stage)**
4. 选包时选 **All packages**（新包搜不到，只能选这个）
5. Expiration 选 **7 days**，生成，复制 `npm_...`

写进一个临时文件（不要提交）：

```sh
# .npmrc.publish
//registry.npmjs.org/:_authToken=npm_xxxxxxxx
registry=https://registry.npmjs.org/
```

发布并验证：

```sh
npm publish --userconfig .npmrc.publish
npm view dsh-session-hall version        # 应该是新版本号
```

完事删掉 `.npmrc.publish`，并在网页上把这个 token 撤销。

## 几个坑

- **首次发布**新包时，npm 会先挂一个 `0.0.0-stage` 占位版本，真正的版本要等几秒到几分钟才出现在 `versions` 列表里。别看到 `0.0.0-stage` 就以为失败了。
- token 必须带 **Bypass 2FA**，否则 `npm publish` 会报 `403 ... Two-factor authentication or granular access token with bypass 2fa enabled is required`。
- 不走 npm 也能装：`dsh plugin --profile web add github:xiaoshuai-007/dsh-session-hall`。
- 这台机器的 npm 账号是 `mwuep58084`（邮箱 1340622553@qq.com），和 GitHub 的 `xiaoshuai-007` 不同名；市场靠 `package.json` 的 `repository` 字段把两者关联起来，别改。

## 上架（一次性的，已经做完）

`awesome-dsh-plugin` 的条目在 `data/plugins/xiaoshuai-007__dsh-session-hall.yml`，改描述就编辑那个文件提 PR。之后的版本更新不需要再动它。
