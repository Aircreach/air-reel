# @aircreach/air-reel-providers-edge-tts

稳定性：B 级：Edge Read Aloud 配音 Provider（插件环，只依赖 core + engine 契约）。

- 真合成走 npm `msedge-tts@2.1.1`（MIT，登记见 ../../docs/04），词级边界齐全。
- 企业代理/自定义 CA：默认读 `https_proxy`/`HTTPS_PROXY` 与 `SSL_CERT_FILE`，
  经 `https-proxy-agent` CONNECT；也可由组合根显式注入。
- 权利状态：生成音频商用权利未获微软明示，caps.rights 显式声明
  `commercial-unconfirmed`；商用导出（rightsRequirement=commercial-confirmed）
  会被协商机制硬过滤，换 Azure S0 等清白通道。
- 错误分类 + 有界重试（指数退避，确定性间隔）；健康检查为浅探活
  （配置可达性），真失败在执行期重试并由协商降级留痕。
