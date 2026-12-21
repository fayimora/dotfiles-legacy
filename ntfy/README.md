# ntfy client configuration

`client.yml` is the authoritative configuration for desktop notifications.
It is linked to `~/.config/ntfy/client.yml` and loaded by the enabled user
service:

```text
systemctl --user status ntfy-client.service
```

The tracked unit is `../systemd/user/ntfy-client.service`. It waits until the
server's HTTPS health endpoint is reachable before starting the subscriber, so
boot-time DNS or Tailscale delays do not cause connection warnings.

The package also installs `/etc/ntfy/client.yml` for the separate system-level
`ntfy-client.service`. That service is disabled and inactive; its configuration
is not used for desktop notifications.

After changing `client.yml`, reload it with:

```sh
systemctl --user restart ntfy-client.service
```
