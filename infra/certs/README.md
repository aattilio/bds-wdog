# Extra CA certificates

`harica-geant-tls-ecc-1.pem` is the public intermediate certificate used by
`www.uniparthenope.it` on HTTPS ports 443 and 8443. Its subject is
`C=GR, O=Hellenic Academic and Research Institutions CA, CN=GEANT TLS ECC 1`,
its issuer is
`C=GR, O=Hellenic Academic and Research Institutions CA, CN=HARICA TLS ECC Root CA 2021`,
its validity runs from 3 January 2025 to 31 December 2039 and its SHA-256
fingerprint is
`6C:DF:0B:A1:71:1E:85:6D:22:8B:A0:0C:A0:4C:5C:1C:3D:79:94:4C:03:7B:71:3B:15:5A:4E:E4:B4:7E:C5:3C`.
The certificate was retrieved from the leaf certificate authority information
access URL `http://crt.harica.gr/HARICA-GEANT-TLS-E1.cer`.

The institutional server sends only its leaf certificate and omits this
intermediate, and Node.js `fetch` does not perform AIA chasing, so TLS
verification fails with an issuer lookup error even though browsers succeed.
The workflow appends this public intermediate to Node's trust store through
`NODE_EXTRA_CA_CERTS`, which keeps certificate verification enabled and never
disables certificate checks. For local live runs use
`NODE_EXTRA_CA_CERTS=infra/certs/harica-geant-tls-ecc-1.pem pnpm watchdog --dry-run`.
The file is a public certificate, not a secret. If the university rotates its
TLS issuer, replace the file with the new intermediate from the leaf
certificate's authority information access URL and update the fingerprint in
this document.
