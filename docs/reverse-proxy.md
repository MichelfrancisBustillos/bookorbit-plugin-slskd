# Reverse proxy examples

BookOrbit only talks to public addresses. Put slskd's API and the file gate behind one hostname under a
common prefix, here `/slskd`:

| Path | Goes to |
|---|---|
| `/slskd/api/v0/...` | slskd (`:5030`), prefix stripped |
| `/slskd/file`, `/slskd/healthz` | the file gate (`:8288`), prefix stripped |

Replace `books.example.org`, the upstream addresses and `203.0.113.10` (BookOrbit's public egress address)
with your own. The allow-list is exactly what the plugin calls; everything else under `/slskd/` is refused.

## Caddy

```caddy
books.example.org {
	@bookorbit client_ip 203.0.113.10 private_ranges

	@slskd_api {
		path /slskd/api/v0/application /slskd/api/v0/searches /slskd/api/v0/searches/* /slskd/api/v0/transfers/downloads/*
		method GET POST DELETE
	}
	handle @slskd_api {
		@denied not client_ip 203.0.113.10 private_ranges
		respond @denied 403
		uri strip_prefix /slskd
		reverse_proxy slskd.internal:5030
	}

	@slskd_file path /slskd/file /slskd/healthz
	handle @slskd_file {
		@denied2 not client_ip 203.0.113.10 private_ranges
		respond @denied2 403
		uri strip_prefix /slskd
		reverse_proxy gate.internal:8288 {
			flush_interval -1
		}
	}
}
```

If BookOrbit reaches you through a Cloudflare tunnel, `client_ip` is the address Cloudflare saw, which Caddy
only knows if you configure `trusted_proxies` for Cloudflare. Check with a request from BookOrbit.

## nginx

```nginx
location ~ ^/slskd/api/v0/(application|searches|transfers/downloads)(/.*)?$ {
    allow 203.0.113.10;
    deny all;
    rewrite ^/slskd/(.*)$ /$1 break;
    proxy_pass http://slskd.internal:5030;
}

location ~ ^/slskd/(file|healthz)$ {
    allow 203.0.113.10;
    deny all;
    rewrite ^/slskd/(.*)$ /$1 break;
    proxy_pass http://gate.internal:8288;
    proxy_buffering off;
    proxy_read_timeout 120s;
}
```

## Checks

```sh
# from BookOrbit's network: should print 200
curl -s -o /dev/null -w "%{http_code}\n" -H "X-API-Key: <slskd key>" https://books.example.org/slskd/api/v0/application
curl -s -o /dev/null -w "%{http_code}\n" https://books.example.org/slskd/healthz
# from anywhere else: should print 403
```
