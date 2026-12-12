# Kasam

Kişisel altın, gümüş ve döviz takip uygulaması: https://sedonet23.github.io/kasa/

## Kullanıcılar

Herkes e-posta ve şifreyle kendi hesabını açar; her kullanıcının varlıkları, varlık paketleri,
hedefleri, alarmları ve varlık geçmişi yalnızca kendisine görünür. Fiyatlar ve fiyat geçmişi ortaktır.
Uygulamaya ilk giriş yapan kişi yöneticidir: giriş sisteminden önceki verileri kendi hesabına taşıyabilir
ve ortak fiyat geçmişinden kayıt silebilir.

### Kurulum (bir kez, bu sırayla)

1. Firebase konsolu → Authentication → Get started → Sign-in method → **Email/Password** → Enable → Save
2. Fiyat kaydedici: yeni `worker/kasam-kaydedici.js` kodunu yapıştır; Settings → Variables and Secrets →
   Add → Secret → `KAYDEDICI_SIFRE` = uzun rastgele bir şifre → Deploy. Worker adresini açınca
   `"kaydedildi"` görünmeli (hesabını ilk çalışmada kendisi açar).
3. Uygulamayı aç → **Hesap oluştur** → ilk kişi olarak eski verilerin taşınmasını onayla.
4. Firebase konsolu → Firestore Database → Rules → `firestore.rules` dosyasının tamamını yapıştır → Publish.
   (Bundan sonra girişsiz eski uygulama sürümleri veriye erişemez.)

## Elazığ fiyat katsayıları

Altın fiyatları = serbest piyasa gram satış × katsayı (10 liraya, çeyrek 5 liraya yuvarlanır). Katsayılar Firestore'daki
`ayarlar/katsayilar` belgesindedir; yönetici uygulamada **Menü → Fiyat katsayıları** sayfasından
Elazığ fiyatlarını yazarak ya da katsayıyı doğrudan girerek değiştirir. `kasam-altin-api` her hesapta
belgeyi okur; belge yoksa koddaki varsayılan katsayıları kullanır. Bu sayfanın çalışması için
`firestore.rules` dosyasının güncel hâli Firebase'de yayınlanmış olmalı.

## Veri kaynakları

| Veri | Kaynak |
|---|---|
| Altın | `kasam-altin-api` worker: serbest piyasa gram fiyatından Elazığ tahmini (kod: `worker/kasam-altin-api.js`; ekeo 11.12.2026'da erişimi kapattı) |
| Döviz, BIST, Brent, Ons | `kasam-piyasa` worker (doviz.com) |
| Gram gümüş | `kasam-kaydedici` worker → yoksa `veri/kasam-veri.json` |
| Yedek veri | `veri/kasam-veri.json` (GitHub Actions, `scripts/veri-cek.js`) |
| Kullanıcı verisi | Firestore (`kasa-9ed57`), giriş: Firebase Authentication (e-posta/şifre) |

## Fiyat kaydedici (worker/kasam-kaydedici.js)

Uygulama kapalıyken de fiyat geçmişi oluşsun diye fiyatı 5 dakikada bir Firestore'a yazar.
Kurulmazsa uygulama eskisi gibi kaydı kendisi yapar (yalnızca açıkken).

1. Cloudflare → Workers & Pages → Create → Worker → adı `kasam-kaydedici` → Deploy
2. Edit code → `worker/kasam-kaydedici.js` dosyasının tamamını yapıştır → Deploy
3. Settings → Triggers → Cron Triggers → Add → `*/5 * * * *`
4. Settings → Bindings → Add → Service binding → Variable name `ALTIN`, Service `kasam-altin-api`.
   (Cloudflare aynı hesaptaki başka bir Worker'a düz isteği engeller: "error code: 1042".)
5. `https://kasam-kaydedici.sedonet23.workers.dev` adresini açınca bir kez çalışıp sonucu gösterir.

Çalıştığı, uygulamada yan menünün en altında "🟢 Fiyat kaydedici çalışıyor" olarak görünür.

## Firestore koleksiyonları

Kişisel (`kullanicilar/<uid>/` altında, yalnızca o kullanıcı erişir):
- `portfoy`, `hedefler` (varsayılan paket), `portfoy_<paket>`, `hedefler_<paket>`
- `ayarlar/sahipler`: varlık paketleri listesi (kullanıcının tüm cihazlarında ortak)
- `varlikGunluk/<gün>`, `varlikGunluk_<paket>/<gün>`: paket başına varlık değeri geçmişi
- `alarmlar`

Ortak (kökte):
- `fiyatGunluk/<gün>`: fiyat geçmişi, gün başına bir doküman (`kayitlar` dizisi)
- `ayarlar/kaydedici`: fiyat kaydedicinin son çalışması ve güncel fiyatı
- `ayarlar/yonetim`: yönetici (ilk giriş yapan)
- `fiyatGecmisi`: eski düzen fiyat geçmişi; cihazlarda ilk açılışta `fiyatGunluk`'a taşınır
- Kökteki `portfoy`, `hedefler`, `alarmlar`, `ayarlar/sahipler`, `varlikGunluk*`: giriş sisteminden önceki
  veriler; yöneticinin hesabına kopyalanır, yedek olarak yerinde kalır (yalnızca okunur)

Kurallar: `firestore.rules`
