// =====================================================================
// Kasam — altın fiyatı Worker'ı (kasam-altin-api)
// =====================================================================
// Ne yapar: Kasam'ın ana altın fiyatlarını verir: 24 Ayar Has, 24 Ayar 1 Gram, 22 Ayar,
// Çeyrek, Yarım ve Tam (alış ve satış). Uygulama, fiyat kaydedici Worker ve GitHub'daki
// yedek veri betiği fiyatı buradan alır.
//
// Kaynak: Eskiden fiyatlar ekeo'dan (Elazığ Kuyumcular Odası) alınıyordu. ekeo 11 Aralık 2026
// sabahı sunucumuzun isteklerini reddetmeye başladı (HTTP 403). İzinleri olmadan devam
// edilmez; bu kod ekeo'ya hiç istek atmaz.
//
// Artık fiyatlar Harem'in herkese açık doviz.com sayfasındaki gram altın SATIŞ fiyatından
// hesaplanır:
//     ürün fiyatı = Harem gram satış × Elazığ katsayısı, 10 liraya (çeyrek 5 liraya) yuvarlanır
// Katsayıları kendimiz çıkardık: ekeo'nun 10 Aralık 2026 18:04'teki fiyatlarının, aynı anda
// (20 saniye arayla) alınan Harem gram satış fiyatına oranı. 11 Aralık'taki ekeo fiyatlarıyla
// denendi; ortalama sapma yaklaşık %0,2. Bu yüzden fiyatlar TAHMİNİDİR ve uygulamada öyle
// yazar.
//
// Katsayılar Firebase'deki ayarlar/katsayilar belgesinden okunur; yönetici uygulamadaki
// Menü → Fiyat katsayıları sayfasından değiştirir (kodu yeniden yapıştırmak gerekmez).
// Belge yoksa ya da okunamazsa aşağıdaki VARSAYILAN_KATSAYILAR kullanılır.
//
// Kurulum: Cloudflare → Workers & Pages → kasam-altin-api → Edit code → eski kodun tamamını
// silip bu dosyanın tamamını yapıştır → Deploy.
//
// Cevap (eski biçimle aynı alanlar):
//   { altinKaynak, altinKaynakAdi, bazFiyat, guncellemeZamani, gram24a, gram24s, ...,
//     katsayilar, katsayiKaynagi ('yonetici' | 'varsayilan'), katsayiZamani }
// =====================================================================

const HAREM_SAYFASI = 'https://altin.doviz.com/harem';
// Herkesin okuyabildiği katsayı belgesi (Firebase web anahtarı uygulamada da açık; gizli değildir)
const KATSAYI_BELGESI = 'https://firestore.googleapis.com/v1/projects/kasa-9ed57/databases/(default)/documents/ayarlar/katsayilar?key=AIzaSyCOKlF_wG8VMqTYrh8uxJz9npbZy6qgt2c';

// Harem gram altın satış fiyatıyla çarpılır (10 Aralık 2026 18:04, Harem gram satış 6.200,20).
// Uygulamadaki yönetici sayfasında da aynı değerler "varsayılan" olarak durur.
const VARSAYILAN_KATSAYILAR = {
    gram24a: 0.98706, gram24s: 0.99997,         // 24 Ayar Has
    gram24_1g_a: 0.99029, gram24_1g_s: 1.03868, // 24 Ayar 1 Gram
    gram22a: 0.89836, gram22s: 0.98868,         // 22 Ayar
    ceyreka: 1.61124, ceyreks: 1.69188,         // Çeyrek
    yarima: 3.22248, yarims: 3.38376,           // Yarım
    ataa: 6.5643, atas: 6.80623                 // Tam
};

// Yuvarlama adımı (lira); burada olmayanlar 10 liraya yuvarlanır
const YUVARLAMA = { ceyreka: 5, ceyreks: 5 };

// doviz.com'a yük olmamak için sonuç 1 dakika bellekte tutulur. Sayfaya ulaşılamazsa,
// 30 dakikadan yeni son sonuç verilir.
const ONBELLEK_MS = 60 * 1000;
const ESKI_SONUC_MS = 30 * 60 * 1000;
let onbellek = null; // { alindi: ms, govde: metin }
let sonKatsayilar = null; // belge okunamazsa son okunan kullanılır

const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS'
};
const SAYI = '(-?[\\d.]{1,9},\\d{2,4})';

function metinSayi(s) {
    const n = parseFloat(String(s).replace(/\./g, '').replace(',', '.'));
    return isNaN(n) ? null : n;
}
function duzMetin(html) {
    return String(html)
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ');
}

// Tablo satırı düz metne çevrilince: "Gram Altın 12:29 6.125,08 6.199,61 %0,21"
function gramAltinSatiri(html) {
    const kalip = new RegExp('^Gram Altın\\s+(?:(\\d{1,2}:\\d{2})\\s+)?' + SAYI + '\\s+' + SAYI);
    for (const parca of String(html).split(/<tr\b[^>]*>/i).slice(1)) {
        const m = duzMetin(parca.split(/<\/tr>/i)[0]).trim().match(kalip);
        if (m) return { saat: m[1] || null, alis: metinSayi(m[2]), satis: metinSayi(m[3]) };
    }
    // Sayfa düzeni değişirse bütün metinde aranır ("Eski Gram Altın" gibi satırlar hariç)
    const m = duzMetin(html).match(new RegExp('(?<!Eski )Gram Altın\\s+(?:(\\d{1,2}:\\d{2})\\s+)?' + SAYI + '\\s+' + SAYI));
    return m ? { saat: m[1] || null, alis: metinSayi(m[2]), satis: metinSayi(m[3]) } : null;
}

// Sayfadaki "12:29" saatini bugünün İstanbul tarihiyle birleştirir (Türkiye UTC+3, yaz saati yok)
function fiyatZamani(saat, simdi) {
    if (!saat) return simdi.toISOString();
    const gun = simdi.toLocaleDateString('sv-SE', { timeZone: 'Europe/Istanbul' });
    let t = new Date(`${gun}T${saat.padStart(5, '0')}:00+03:00`);
    if (isNaN(t)) return simdi.toISOString();
    if (t.getTime() - simdi.getTime() > 5 * 60 * 1000) t = new Date(t.getTime() - 24 * 60 * 60 * 1000); // gece yarısından önceki fiyat
    return t.toISOString();
}

// Yöneticinin kaydettiği katsayılar. Her değer varsayılanın yarısı ile 1,5 katı arasında olmalı
// (yanlış yazılmış bir sayı fiyatları bozmasın); olmayan ya da aralık dışı olan varsayılanda kalır.
async function katsayilariGetir() {
    try {
        const r = await fetch(KATSAYI_BELGESI, { signal: AbortSignal.timeout(8000) });
        if (r.status === 404) return (sonKatsayilar = { katsayilar: { ...VARSAYILAN_KATSAYILAR }, kaynak: 'varsayilan', zaman: null });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const d = await r.json();
        const alanlar = (d.fields && d.fields.katsayilar && d.fields.katsayilar.mapValue && d.fields.katsayilar.mapValue.fields) || {};
        const katsayilar = { ...VARSAYILAN_KATSAYILAR };
        let gecerli = 0;
        for (const [ad, v] of Object.entries(alanlar)) {
            const n = Number(v.doubleValue !== undefined ? v.doubleValue : v.integerValue);
            const vars = VARSAYILAN_KATSAYILAR[ad];
            if (vars && n > vars * 0.5 && n < vars * 1.5) { katsayilar[ad] = n; gecerli++; }
        }
        return (sonKatsayilar = { katsayilar, kaynak: gecerli ? 'yonetici' : 'varsayilan', zaman: (d.fields.zaman && d.fields.zaman.stringValue) || null });
    } catch (e) {
        return sonKatsayilar || { katsayilar: { ...VARSAYILAN_KATSAYILAR }, kaynak: 'varsayilan', zaman: null };
    }
}

async function fiyatlariHesapla() {
    const [r, k] = await Promise.all([
        fetch(HAREM_SAYFASI, { headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'text/html' }, signal: AbortSignal.timeout(12000) }),
        katsayilariGetir()
    ]);
    if (!r.ok) throw new Error('doviz.com HTTP ' + r.status);
    const gram = gramAltinSatiri(await r.text());
    if (!gram || !(gram.satis > 1000 && gram.satis < 100000)) throw new Error('Harem gram altın fiyatı sayfada bulunamadı');
    const sonuc = {
        altinKaynak: 'harem-elazig-tahmini',
        altinKaynakAdi: 'Elazığ tahmini (Harem)',
        bazFiyat: gram.satis,
        guncellemeZamani: fiyatZamani(gram.saat, new Date()),
        katsayilar: k.katsayilar,
        katsayiKaynagi: k.kaynak,
        katsayiZamani: k.zaman
    };
    for (const [anahtar, katsayi] of Object.entries(k.katsayilar)) {
        const adim = YUVARLAMA[anahtar] || 10;
        sonuc[anahtar] = Math.round(gram.satis * katsayi / adim) * adim;
    }
    return sonuc;
}

function jsonYanit(govde, durum) {
    return new Response(govde, {
        status: durum || 200,
        headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=30' }
    });
}

export default {
    async fetch(request) {
        if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
        if (onbellek && Date.now() - onbellek.alindi < ONBELLEK_MS) return jsonYanit(onbellek.govde);
        try {
            const govde = JSON.stringify(await fiyatlariHesapla());
            onbellek = { alindi: Date.now(), govde };
            return jsonYanit(govde);
        } catch (e) {
            if (onbellek && Date.now() - onbellek.alindi < ESKI_SONUC_MS) return jsonYanit(onbellek.govde);
            return jsonYanit(JSON.stringify({ hata: 'Harem: ' + (e && e.message || String(e)) }), 502);
        }
    }
};
