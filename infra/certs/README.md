# Extra CA certificates

`harica-geant-tls-ecc-1.pem` is the public intermediate certificate used by
`www.uniparthenope.it` (HTTPS 443 and 8443):

- Subject: `C=GR, O=Hellenic Academic and Research Institutions CA, CN=GEANT TLS ECC 1`
- Issuer: `C=GR, O=Hellenic Academic and Research Institutions CA, CN=HARICA TLS ECC Root CA 2021`
- Validity: `2025-01-03` → `2039-12-31`
- SHA-256 fingerprint:
  `6C:DF:0B:A1:71:1E:85:6D:22:8B:A0:0C:A0:4C:5C:1C:3D:79:94:4C:03:7B:71:3B:15:5A:4E:E4:B4:7E:C5:3C`
- Retrieved from the leaf certificate AIA `CA Issuers` URL:
  `http://crt.harica.gr/HARICA-GEANT-TLS-E1.cer`

The institutional server sends only its leaf certificate and omits this
intermediate. Node.js `fetch` does not perform AIA chasing, so TLS verification
fails with `unable to get local issuer certificate` / `fetch failed` even
though browsers succeed. The workflow appends this public intermediate to
Node's trust store through `NODE_EXTRA_CA_CERTS`; TLS verification remains
enabled and no certificate check is disabled.

For local runs that need live network access:

```bash
NODE_EXTRA_CA_CERTS=infra/certs/harica-geant-tls-ecc-1.pem pnpm watchdog --dry-run
```

This is a public certificate, not a secret. If the university rotates its TLS
issuer, replace the file with the new intermediate from the leaf's AIA URL and
update the fingerprint above.
