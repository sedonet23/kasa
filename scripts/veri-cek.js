// Kasam — statik yedek veri üretici
// Altın + döviz + piyasa verisini çeker, veri/kasam-veri.json dosyasına yazar.
// Bu dosya GitHub Actions tarafından periyodik çalıştırılır; uygulama altın fiyatlarını
// bu dosyadan, döviz/piyasayı worker'a ulaşamazsa yine buradan okur.

const fs = require('fs');
const path = require('path');

const sayi = (str) => {
    if (!str) return null;
    const n = parseFloat(String(str).replace(/\./g, '').replace(',', '.'));
    return isNaN(n) ? null : n;
};

const duzMetin = (html) => html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

async function duzMetinAl(url, zamanAsimiMs, maxUzunluk) {
    const denetleyici = new AbortController();
    const zamanlayici = setTimeout(() => denetleyici.abort(), zamanAsimiMs || 15000);
    try {
        const r = await fetch(url, {
            headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'text/html' },
            redirect: 'follow',
            signal: denetleyici.signal
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}: ${url}`);
        const buf = await r.arrayBuffer();
        const html = Buffer.from(buf).toString('utf-8');
        let text = duzMetin(html);
        if (maxUzunluk && text.length > maxUzunluk) text = text.slice(0, maxUzunluk);
        return text;
    } finally {
        clearTimeout(zamanlayici);
    }
}

// ============================================================
// ALTIN — kasam-altin-api worker (kaynağı api.ekeo.com.tr)
// ============================================================
async function altinGetir() {
    const r = await fetch('https://kasam-altin-api.sedonet23.workers.dev/', { signal: AbortSignal.timeout(15000) });
    const data = await r.json();
    if (!r.ok || data.hata) throw new Error(`Worker hatası: ${data.hata || r.status}`);
    if (!(data.gram24s > 0)) throw new Error('Worker geçersiz veri döndürdü');
    const { guncellemeZamani, ...altin } = data;
    return { ...altin, altinZamani: guncellemeZamani };
}

// ============================================================
// GÜMÜŞ — altin.doviz.com/gumus (önce Harem kuyumcu fiyatı, yoksa piyasa)
// ekeo gümüş fiyatı vermiyor. Aynı çözümleme worker/kasam-kaydedici.js'de de var.
// ============================================================
async function gumusGetir() {
    const text = await duzMetinAl('https://altin.doviz.com/gumus', 15000, 400000);
    let m = text.match(/Harem\s+([\d.]{1,7},\d{2})\s+([\d.]{1,7},\d{2})\s+[\d.]{1,7},\d{2}\s+%/);
    let kaynak = 'Harem (altin.doviz.com)';
    if (!m) {
        m = text.match(/Alış\s*\/\s*Satış\s+([\d.]{1,7},\d{2})\s*\/\s*([\d.]{1,7},\d{2})/);
        kaynak = 'altin.doviz.com';
    }
    if (!m) throw new Error('Gümüş fiyatı bulunamadı - sayfa yapısı değişmiş olabilir');
    const gumusa = sayi(m[1]), gumuss = sayi(m[2]);
    if (!(gumusa > 0) || !(gumuss > 0)) throw new Error('Gümüş fiyatı geçersiz');
    return { gumusa, gumuss, gumusKaynak: kaynak };
}

// ============================================================
// DÖVİZ — kur.doviz.com (serbest piyasa tablosu, ~50 kur)
// ============================================================
async function dovizGetir() {
    const text = await duzMetinAl('https://kur.doviz.com', 15000, 350000);

    const re = /\b([A-Z]{3})\b[^%\d]{0,60}?(\d+,\d+)\s+(\d+,\d+)\s+\d+,\d+\s+\d+,\d+\s+%(-?\d+,\d+)/g;
    const dovizler = [];
    const gorulen = new Set();
    let m;
    while ((m = re.exec(text)) !== null) {
        const kod = m[1];
        if (kod === 'TRY' || gorulen.has(kod)) continue;
        gorulen.add(kod);
        dovizler.push({
            kod,
            alis: sayi(m[2]),
            satis: sayi(m[3]),
            degisimYuzde: sayi(m[4])
        });
    }

    if (dovizler.length === 0) {
        throw new Error('Hiç döviz satırı bulunamadı - sayfa yapısı değişmiş olabilir');
    }

    return { dovizler, dovizKaynak: 'kur.doviz.com' };
}

// ============================================================
// PİYASALAR — www.doviz.com (BIST 100 / Brent Petrol / Ons Altın)
// ============================================================
async function piyasaGetir() {
    const text = await duzMetinAl('https://www.doviz.com', 15000, 300000);

    const bul = (etiket) => {
        const kacis = etiket.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(kacis + '\\s+\\$?([\\d.,]+)\\s+%');
        const eslesme = text.match(re);
        return eslesme ? sayi(eslesme[1]) : null;
    };

    const bist100 = bul('BIST 100');
    const petrol = bul('Brent Petrol');
    const ons = bul('Altın Ons') ?? bul('Ons Altın');

    if (bist100 === null && petrol === null && ons === null) {
        throw new Error('BIST 100 / Petrol / Ons hiçbiri bulunamadı - sayfa yapısı değişmiş olabilir');
    }

    return { bist100, petrol, ons, piyasaKaynak: 'www.doviz.com' };
}

// ============================================================
// DİĞER KAYNAKLAR (bilgi amaçlı) — fiyat kaydedici Worker'ın kodu aynen kullanılır,
// böylece ayrıştırma tek yerde durur. Worker'a ulaşılamazsa uygulama buradaki kopyayı gösterir.
// ============================================================
async function kaynaklarGetir() {
    const kod = fs.readFileSync(path.join(__dirname, '..', 'worker', 'kasam-kaydedici.js'), 'utf8');
    const worker = (await import('data:text/javascript;base64,' + Buffer.from(kod).toString('base64'))).default;
    const yanit = await worker.fetch(new Request('https://yerel/kaynaklar'), {}, null);
    if (!yanit.ok) throw new Error('kaynaklar: HTTP ' + yanit.status);
    const veri = await yanit.json();
    const dolu = veri.kaynaklar.filter(k => k.urunler.length).length;
    console.log(`Diğer kaynaklar: ${dolu}/${veri.kaynaklar.length} kaynaktan fiyat alındı`);
    veri.kaynaklar.filter(k => k.hata).forEach(k => console.log(`  ${k.ad}: ${k.hata}`));
    if (!dolu) throw new Error('hiçbir kaynaktan fiyat alınamadı');
    return veri;
}

// GEÇİCİ İNCELEME: elazig.sarrafiye.net fiyatları hangi adresten yüklüyor (bir kez çalışıp silinecek)
async function sarrafiyeIncele() {
    const r = await fetch('https://elazig.sarrafiye.net/', { signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'Mozilla/5.0' } });
    const html = await r.text();
    console.log('INCELE durum', r.status, 'uzunluk', html.length);
    for (const m of html.matchAll(/<script[^>]*src=["']([^"']+)["']/gi)) console.log('INCELE src', m[1]);
    const desen = /(fetch\s*\(|XMLHttpRequest|\$\.(ajax|get|getJSON)|axios|firebase|script\.google|googleapis|\.json|\/api\/|wss?:\/\/|https?:\/\/[a-z0-9.-]+\/[^"'\s)]*)/gi;
    const goruldu = new Set();
    for (const m of html.matchAll(desen)) {
        const parca = html.slice(Math.max(0, m.index - 60), m.index + 140).replace(/\s+/g, ' ');
        const anahtar = parca.slice(40, 120);
        if (goruldu.has(anahtar) || /blogger\.googleusercontent|blogblog|gstatic|schema\.org|w3\.org|sarrafiye\.net\/20|fonts\./.test(parca)) continue;
        goruldu.add(anahtar);
        if (goruldu.size > 60) break;
        console.log('INCELE ~', parca);
    }
}

async function calistir() {
    try { await sarrafiyeIncele(); } catch (e) { console.log('INCELE hata', e.message); }
    const sonuc = {};

    const [altinSonuc, dovizSonuc, piyasaSonuc, gumusSonuc, kaynakSonuc] = await Promise.allSettled([
        altinGetir(), dovizGetir(), piyasaGetir(), gumusGetir(), kaynaklarGetir()
    ]);

    if (altinSonuc.status === 'fulfilled') {
        Object.assign(sonuc, altinSonuc.value);
    } else {
        console.error('Altın hatası:', altinSonuc.reason.message);
        sonuc.altinHata = altinSonuc.reason.message;
    }

    if (dovizSonuc.status === 'fulfilled') {
        Object.assign(sonuc, dovizSonuc.value);
    } else {
        console.error('Döviz hatası:', dovizSonuc.reason.message);
        sonuc.dovizHata = dovizSonuc.reason.message;
    }

    if (piyasaSonuc.status === 'fulfilled') {
        Object.assign(sonuc, piyasaSonuc.value);
    } else {
        console.error('Piyasa hatası:', piyasaSonuc.reason.message);
        sonuc.piyasaHata = piyasaSonuc.reason.message;
    }

    if (gumusSonuc.status === 'fulfilled') {
        Object.assign(sonuc, gumusSonuc.value);
    } else {
        console.error('Gümüş hatası:', gumusSonuc.reason.message);
        sonuc.gumusHata = gumusSonuc.reason.message;
    }

    if (kaynakSonuc.status === 'fulfilled') {
        sonuc.kaynaklar = kaynakSonuc.value;
    } else {
        console.error('Diğer kaynaklar hatası:', kaynakSonuc.reason.message);
        sonuc.kaynaklarHata = kaynakSonuc.reason.message;
    }

    sonuc.guncellemeZamani = new Date().toISOString();

    const cikisDizini = path.join(__dirname, '..', 'veri');
    fs.mkdirSync(cikisDizini, { recursive: true });
    fs.writeFileSync(path.join(cikisDizini, 'kasam-veri.json'), JSON.stringify(sonuc, null, 2));

    console.log('Yazıldı: veri/kasam-veri.json');
    console.log(JSON.stringify(sonuc, null, 2));

    // En az altın VEYA döviz başarılıysa iş başarılı sayılsın (ikisi birden
    // düşerse workflow'u "başarısız" işaretleyip fark edilmesini sağla).
    if (altinSonuc.status === 'rejected' && dovizSonuc.status === 'rejected') {
        process.exit(1);
    }
}

calistir().catch(e => {
    console.error('Beklenmeyen hata:', e);
    process.exit(1);
});
