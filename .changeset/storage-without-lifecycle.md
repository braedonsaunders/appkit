---
'@braedonsaunders/appkit-storage': patch
---

Storage readiness works with S3 servers that have no bucket lifecycle API. Expiry of pending and transient objects is then up to the storage operator.
