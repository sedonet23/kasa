// Kasam fiyat kaydedici — Cloudflare Worker
//
// Ne yapar: Her çalıştığında altın fiyatlarını (kasam-altin-api, kaynağı ekeo) ve gram gümüş
// fiyatını (altin.doviz.com, önce Harem kuyumcu fiyatı) alır.
//   • Fiyat en son kayıttan farklıysa Firestore'da fiyatGunluk/<gün> dokümanına ekler;
//     aynıysa kayıt yapmaz (yalnızca değişiklikler kaydedilir).
//     Böylece uygulama kapalıyken de fiyat geçmişi kesintisiz oluşur.
//   • Her çalışmada ayarlar/kaydedici dokümanına "nabız" yazar (son çalışma + güncel fiyat).
//     Uygulama bunu görünce kendi otomatik kaydını bırakır ve gümüş fiyatını buradan alır.
//
// Kurulum (bir kez):
//   1. Cloudflare → Workers & Pages → Create → Worker → adı: kasam-kaydedici → Deploy
//   2. Edit code → bu dosyanın tamamını yapıştır → Deploy
//   3. Settings → Triggers → Cron Triggers → Add → */5 * * * *  (5 dakikada bir)
//   3b. Settings → Bindings → Add → Service binding → Variable name: ALTIN, Service: kasam-altin-api
//       (Cloudflare aynı hesaptaki Worker'a düz isteği engeller: "error code: 1042")
//   3c. Settings → Variables and Secrets → Add → Type: Secret, Name: KAYDEDICI_SIFRE,
//       Value: uzun rastgele bir şifre (en az 6 karakter) → Deploy.
//       Uygulamada giriş sistemi var; veritabanı kuralları yalnızca giriş yapanlara izin verir.
//       Kaydedici bu şifreyle kendi hesabına (KAYDEDICI_EPOSTA) giriş yapar; hesap yoksa ilk
//       çalışmada kendisi açar. (Firebase → Authentication → E-posta/Şifre açık olmalı.)
//   4. Deneme: https://kasam-kaydedici.<hesap>.workers.dev adresini açınca bir kez çalışır
//      ve sonucu gösterir.

const PROJE = 'kasa-9ed57';
const API_ANAHTARI = 'AIzaSyCOKlF_wG8VMqTYrh8uxJz9npbZy6qgt2c';
const ALTIN_API = 'https://kasam-altin-api.sedonet23.workers.dev/';
const GUMUS_SAYFASI = 'https://altin.doviz.com/gumus';
const BELGELER = `projects/${PROJE}/databases/(default)/documents`;
const FIRESTORE = `https://firestore.googleapis.com/v1/${BELGELER}`;
const KIMLIK = 'https://identitytoolkit.googleapis.com/v1/accounts';
// Veritabanı kurallarında bu e-posta "fiyat kaydedici" olarak tanınır (firestore.rules)
const KAYDEDICI_EPOSTA = 'kaydedici@kasa-9ed57.firebaseapp.com';

const ALTIN_ANAHTARLARI = ['gram24s', 'gram24a', 'gram24_1g_s', 'gram24_1g_a', 'gram22s', 'gram22a',
    'ceyreks', 'ceyreka', 'yarims', 'yarima', 'atas', 'ataa'];
const GUMUS_ANAHTARLARI = ['gumuss', 'gumusa'];
const TUM_ANAHTARLAR = [...ALTIN_ANAHTARLARI, ...GUMUS_ANAHTARLARI];

// "1.094,61" → 1094.61 (sayfa metni için)
function metinSayi(s) {
    if (s === null || s === undefined) return null;
    const n = parseFloat(String(s).replace(/\./g, '').replace(',', '.'));
    return isNaN(n) ? null : n;
}

function duzMetin(html) {
    return html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ');
}

// Cloudflare aynı hesaptaki başka bir Worker'a (kasam-altin-api) düz fetch'i engeller
// ("error code: 1042"). Bu yüzden istek "ALTIN" servis bağlantısı üzerinden gider.
async function altinGetir(env) {
    const istek = { signal: AbortSignal.timeout(15000) };
    const r = (env && env.ALTIN && env.ALTIN.fetch) ? await env.ALTIN.fetch(ALTIN_API, istek) : await fetch(ALTIN_API, istek);
    const metin = await r.text();
    if (/error code:\s*1042/i.test(metin)) {
        throw new Error('Altın: Cloudflare Worker\'dan Worker\'a erişimi engelledi (1042). Settings → Bindings → Service binding ekleyin: ad ALTIN, servis kasam-altin-api.');
    }
    let d;
    try { d = JSON.parse(metin); } catch (e) { throw new Error('Altın: beklenmeyen cevap (HTTP ' + r.status + '): ' + metin.slice(0, 80)); }
    if (!r.ok || d.hata) throw new Error('Altın: ' + (d.hata || 'HTTP ' + r.status));
    const f = {};
    ALTIN_ANAHTARLARI.forEach(k => {
        const v = typeof d[k] === 'number' ? d[k] : metinSayi(d[k]);
        if (v > 0) f[k] = v;
    });
    if (!(f.gram24s > 0)) throw new Error('Altın: geçersiz veri');
    return f;
}

async function gumusGetir() {
    const r = await fetch(GUMUS_SAYFASI, {
        headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'text/html' },
        signal: AbortSignal.timeout(15000)
    });
    if (!r.ok) throw new Error('Gümüş: HTTP ' + r.status);
    const metin = duzMetin(await r.text());
    // Kuyumcu fiyatı tablodaki "Harem 91,49 99,34 7,85 %8,58" satırı (alış, satış, makas, %)
    let m = metin.match(/Harem\s+([\d.]{1,7},\d{2})\s+([\d.]{1,7},\d{2})\s+[\d.]{1,7},\d{2}\s+%/);
    let kaynak = 'Harem';
    if (!m) {
        // Bulunamazsa sayfa başındaki piyasa fiyatı: "Alış / Satış 94,55 / 94,61"
        m = metin.match(/Alış\s*\/\s*Satış\s+([\d.]{1,7},\d{2})\s*\/\s*([\d.]{1,7},\d{2})/);
        kaynak = 'doviz.com';
    }
    if (!m) throw new Error('Gümüş: fiyat sayfada bulunamadı');
    const gumusa = metinSayi(m[1]), gumuss = metinSayi(m[2]);
    if (!(gumusa > 0) || !(gumuss > 0) || gumusa > gumuss * 1.5) throw new Error('Gümüş: geçersiz değer');
    return { gumusa, gumuss, kaynak };
}

// ----- Firestore REST -----
function kodla(v) {
    if (typeof v === 'boolean') return { booleanValue: v };
    if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    if (v && typeof v === 'object') {
        const fields = {};
        Object.keys(v).forEach(k => { if (v[k] !== undefined && v[k] !== null) fields[k] = kodla(v[k]); });
        return { mapValue: { fields } };
    }
    return { stringValue: String(v) };
}

function coz(v) {
    if (!v) return undefined;
    if ('integerValue' in v) return Number(v.integerValue);
    if ('doubleValue' in v) return v.doubleValue;
    if ('booleanValue' in v) return v.booleanValue;
    if ('stringValue' in v) return v.stringValue;
    if ('nullValue' in v) return null;
    if ('arrayValue' in v) return (v.arrayValue.values || []).map(coz);
    if ('mapValue' in v) {
        const o = {};
        Object.entries(v.mapValue.fields || {}).forEach(([k, x]) => { o[k] = coz(x); });
        return o;
    }
    return undefined;
}

function enSonKayit(fields) {
    const kayitlar = (fields && fields.kayitlar) ? coz(fields.kayitlar) : [];
    if (!kayitlar.length) return null;
    return kayitlar.reduce((a, b) => (String(a.zaman) > String(b.zaman) ? a : b));
}

// ---- Giriş: kurallar yalnızca giriş yapmış hesaplara izin verir ----
let jeton = null; // { idToken, bitis } — Worker örneği yaşadıkça (yaklaşık 1 saat) tekrar kullanılır
async function kimlikIstegi(islem, eposta, sifre) {
    const r = await fetch(`${KIMLIK}:${islem}?key=${API_ANAHTARI}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: eposta, password: sifre, returnSecureToken: true }),
        signal: AbortSignal.timeout(15000)
    });
    const d = await r.json().catch(() => ({}));
    return { ok: r.ok, d, mesaj: (d && d.error && d.error.message) || ('HTTP ' + r.status) };
}
async function jetonAl(env) {
    const sifre = env && env.KAYDEDICI_SIFRE;
    if (!sifre) return null; // şifre tanımlı değilse girişsiz dener (yalnızca eski, herkese açık kurallarla çalışır)
    if (jeton && jeton.bitis > Date.now() + 60000) return jeton.idToken;
    const eposta = (env && env.KAYDEDICI_EPOSTA) || KAYDEDICI_EPOSTA;
    let g = await kimlikIstegi('signInWithPassword', eposta, sifre);
    if (!g.ok) {
        if (/OPERATION_NOT_ALLOWED/.test(g.mesaj)) throw new Error('Kaydedici girişi: Firebase\'de E-posta/Şifre girişi açık değil (Authentication → Sign-in method).');
        // Hesap yoksa (ilk çalışma) açılır; varsa şifre yanlıştır
        const k = await kimlikIstegi('signUp', eposta, sifre);
        if (k.ok) g = k;
        else if (/EMAIL_EXISTS/.test(k.mesaj)) throw new Error('Kaydedici girişi: KAYDEDICI_SIFRE yanlış (' + g.mesaj + ').');
        else throw new Error('Kaydedici girişi: ' + k.mesaj);
    }
    jeton = { idToken: g.d.idToken, bitis: Date.now() + (Number(g.d.expiresIn) || 3600) * 1000 };
    return jeton.idToken;
}
function basliklar(idToken, ek) {
    const h = Object.assign({}, ek || {});
    if (idToken) h.Authorization = 'Bearer ' + idToken;
    return h;
}

// Karşılaştırma, hangi günde olursa olsun en son kayıtla yapılır. Eskiden yalnızca bugünün
// dokümanına bakılıyordu; her gece yeni gün başlayınca (03:00) fiyat aynı olsa da kayıt atılıyordu.
async function sonKayitGetir(koleksiyon, gun, idToken) {
    try {
        const r = await fetch(`${FIRESTORE}:runQuery?key=${API_ANAHTARI}`, {
            method: 'POST',
            headers: basliklar(idToken, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({ structuredQuery: {
                from: [{ collectionId: koleksiyon }],
                orderBy: [{ field: { fieldPath: '__name__' }, direction: 'DESCENDING' }],
                limit: 1
            } }),
            signal: AbortSignal.timeout(15000)
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const sonuc = await r.json();
        const satir = (Array.isArray(sonuc) ? sonuc : []).find(x => x && x.document);
        return satir ? enSonKayit(satir.document.fields) : null;
    } catch (e) {
        // Sorgu çalışmazsa bugünün dokümanına bak
        const r = await fetch(`${FIRESTORE}/${koleksiyon}/${gun}?key=${API_ANAHTARI}`, { headers: basliklar(idToken), signal: AbortSignal.timeout(15000) });
        if (r.status === 404) return null;
        if (!r.ok) throw new Error('Firestore okuma: HTTP ' + r.status);
        return enSonKayit((await r.json()).fields);
    }
}

async function yaz(writes, idToken) {
    const r = await fetch(`${FIRESTORE}:commit?key=${API_ANAHTARI}`, {
        method: 'POST',
        headers: basliklar(idToken, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ writes }),
        signal: AbortSignal.timeout(15000)
    });
    if (!r.ok) throw new Error('Firestore yazma: HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
}

async function calistir(env) {
    const koleksiyon = (env && env.KOLEKSIYON) || 'fiyatGunluk';
    const nabizDoc = (env && env.NABIZ_DOC) || 'kaydedici';
    const zaman = new Date().toISOString();
    const gun = zaman.slice(0, 10);
    const nabizAdi = `${BELGELER}/ayarlar/${nabizDoc}`;

    let idToken = null;
    try { idToken = await jetonAl(env); }
    catch (e) { return { kaydedildi: false, hata: e.message }; } // girişsiz yazılamaz; sonuç tarayıcıda görünür

    const [altin, gumus, son] = await Promise.allSettled([altinGetir(env), gumusGetir(), sonKayitGetir(koleksiyon, gun, idToken)]);

    if (altin.status === 'rejected') {
        // Altın alınamadıysa kayıt yok; "sonCalisma" eskide kalır, 15 dk sonra uygulamalar
        // kendi kayıtlarına geri döner.
        const hata = altin.reason.message;
        await yaz([{
            update: { name: nabizAdi, fields: { sonHata: kodla(hata), sonHataZamani: kodla(zaman) } },
            updateMask: { fieldPaths: ['sonHata', 'sonHataZamani'] }
        }], idToken);
        return { kaydedildi: false, hata };
    }

    const sonKayit = son.status === 'fulfilled' ? son.value : null;
    const fiyat = { ...altin.value };
    const hatalar = [];
    if (gumus.status === 'fulfilled') {
        fiyat.gumusa = gumus.value.gumusa;
        fiyat.gumuss = gumus.value.gumuss;
    } else {
        hatalar.push(gumus.reason.message);
        // Gümüş alınamadıysa önceki kayıttaki değerle devam et (sahte "değişim" olmasın)
        if (sonKayit && sonKayit.gumuss > 0) { fiyat.gumuss = sonKayit.gumuss; fiyat.gumusa = sonKayit.gumusa; }
    }
    if (son.status === 'rejected') hatalar.push(son.reason.message);

    const degisti = !sonKayit || TUM_ANAHTARLAR.some(k => (Number(sonKayit[k]) || 0) !== (Number(fiyat[k]) || 0));
    const writes = [];
    let kayit = null;
    if (degisti && son.status === 'fulfilled') {
        kayit = { zaman, manuel: false, kaynak: 'sunucu', ...fiyat };
        writes.push({
            update: { name: `${BELGELER}/${koleksiyon}/${gun}`, fields: { gun: kodla(gun) } },
            updateMask: { fieldPaths: ['gun'] },
            updateTransforms: [{ fieldPath: 'kayitlar', appendMissingElements: { values: [kodla(kayit)] } }]
        });
    }
    const nabiz = {
        sonCalisma: zaman,
        sonKayit: kayit ? kayit.zaman : (sonKayit ? sonKayit.zaman : ''),
        fiyat,
        gumusKaynak: gumus.status === 'fulfilled' ? gumus.value.kaynak : '',
        sonHata: hatalar.join(' | '),
        surum: 2
    };
    writes.push({ update: { name: nabizAdi, fields: kodla(nabiz).mapValue.fields } });
    await yaz(writes, idToken);
    return { kaydedildi: !!kayit, fiyat, hata: nabiz.sonHata || undefined };
}

export default {
    async scheduled(event, env, ctx) {
        ctx.waitUntil(calistir(env));
    },
    // Adresi tarayıcıda açınca bir kez çalışır ve sonucu gösterir (kurulumu denemek için)
    async fetch(request, env) {
        let sonuc;
        try { sonuc = await calistir(env); } catch (e) { sonuc = { kaydedildi: false, hata: e.message }; }
        return new Response(JSON.stringify(sonuc, null, 2), {
            headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' }
        });
    }
};
