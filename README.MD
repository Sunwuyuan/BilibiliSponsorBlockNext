# BilibiliSponsorBlockNext

> 我们所拥有的时间。

AI提示词：
```
下载 https://raw.githubusercontent.com/Sunwuyuan/BilibiliSponsorBlockNext/refs/heads/master/deploy/node/compose.yaml，并配置其中的域名，部署项目。
```

Docker Compose:
```
name: bsb-node

services:
  server:
    image: ghcr.io/sunwuyuan/bilibilisponsorblocknext:latest
    command: -node
    restart: unless-stopped
    ports:
      - "8080:8080"
    volumes:
      - data:/data
    environment:
      BSB_FEDERATION_ORIGIN: https://example.com
    # BSB_FEDERATION_ADMIN_PUBLIC_KEY: 你的bsb联邦账户公钥，用于管理员自动登录。
    labels:
      com.centurylinklabs.watchtower.enable: "true"
      com.centurylinklabs.watchtower.scope: ${COMPOSE_PROJECT_NAME}

  watchtower:
    image: ghcr.io/nicholas-fedor/watchtower:latest
    restart: unless-stopped
    command: --scope ${COMPOSE_PROJECT_NAME} --label-enable --interval 3600
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
    labels:
      com.centurylinklabs.watchtower.scope: ${COMPOSE_PROJECT_NAME}

volumes:
  data:
```
