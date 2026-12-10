# Kasam

Kişisel altın, gümüş ve döviz takip uygulaması: https://sedonet23.github.io/kasa/

## Veri kaynakları

| Veri | Kaynak |
|---|---|
| Altın | `kasam-altin-api` worker (ekeo) |
| Döviz, BIST, Brent, Ons | `kasam-piyasa` worker (doviz.com) |
| Gram gümüş | `kasam-kaydedici` worker → yoksa `veri/kasam-veri.json` |
| Yedek veri | `veri/kasam-veri.json` (GitHub Actions, `scripts/veri-cek.js`) |
| Kullanıcı verisi | Firestore (`kasa-9ed57`) |

## Fiyat kaydedici (worker/kasam-kaydedici.js)

Uygulama kapalıyken de fiyat geçmişi oluşsun diye fiyatı 5 dakikada bir Firestore'a yazar.
Kurulmazsa uygulama eskisi gibi kaydı kendisi yapar (yalnızca açıkken).

1. Cloudflare → Workers & Pages → Create → Worker → adı `kasam-kaydedici` → Deploy
2. Edit code → `worker/kasam-kaydedici.js` dosyasının tamamını yapıştır → Deploy
3. Settings → Triggers → Cron Triggers → Add → `*/5 * * * *`
4. Settings → Runtime → Compatibility flags → `global_fetch_strictly_public` ekle → Deploy.
   (Cloudflare aynı hesaptaki başka bir Worker'a erişimi bu olmadan engeller: "error code: 1042".
   Alternatif: Settings → Bindings → Service binding, ad `ALTIN`, servis `kasam-altin-api`.)
5. `https://kasam-kaydedici.sedonet23.workers.dev` adresini açınca bir kez çalışıp sonucu gösterir.

Çalıştığı, uygulamada yan menünün en altında "🟢 Fiyat kaydedici çalışıyor" olarak görünür.

## Firestore koleksiyonları

- `portfoy`, `hedefler` (varsayılan hesap), `portfoy_<hesap>`, `hedefler_<hesap>`
- `ayarlar/sahipler`: varlık hesapları listesi (tüm cihazlarda ortak)
- `ayarlar/kaydedici`: fiyat kaydedicinin son çalışması ve güncel fiyatı
- `fiyatGunluk/<gün>`: fiyat geçmişi, gün başına bir doküman (`kayitlar` dizisi)
- `varlikGunluk/<gün>`, `varlikGunluk_<hesap>/<gün>`: hesap başına varlık değeri geçmişi
- `alarmlar`
- `fiyatGecmisi`, `varlikGecmisi`: eski düzen; her cihazda ilk açılışta yeni düzene taşınır
