# mpp2xml — .mpp 在线导入服务

用 [MPXJ](https://www.mpxj.org/) 把 Microsoft Project `.mpp/.mpt/.mpx` 等文件转换成 MSPDI XML，甘特图前端再按 XML 导入。

- `POST /convert`：multipart 字段 `file`（或原始字节），返回 MSPDI XML
- `GET /health`
- 不保存文件：临时文件转换完立即删除，不记录访问日志
- 限制：单文件 30 MB、每 IP 每分钟 20 次，CORS 只允许 `https://wdjiangdev.github.io`

## 部署（Docker）

```bash
cd /opt/docker/mpp2xml
docker compose up -d --build
```

服务只监听本机 `127.0.0.1:18790`，不直接对外开端口；公网经 Cloudflare Tunnel 以自有域名提供 HTTPS，源站地址不出现在公开仓库与前端默认配置里。
公开地址：`https://mpp.6668800.xyz/convert`
