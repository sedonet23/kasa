// Kasam — statik yedek veri üretici
// Altın + döviz + piyasa verisini çeker, veri/kasam-veri.json dosyasına yazar.
// Bu dosya GitHub Actions tarafından periyodik çalıştırılır; uygulama altın fiyatlarını
// bu dosyadan, döviz/piyasayı worker'a ulaşamazsa yine buradan okur.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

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
// ALTIN — ekeo.com.tr
// ============================================================
// Fiyatlar binlik noktalı yazılır (6.010, 206.750). "24", "22", "2026" gibi
// ayar ve yıl sayıları bu kalıba uymadığı için fiyatla karışmaz.
const FIYAT = '(?<![\\d.,])\\d{1,3}(?:\\.\\d{3})+(?:,\\d+)?(?![\\d.])';

// Etiketten hemen sonra gelen "adet" kadar fiyatı döndürür. Etiket sayfada birden
// fazla geçebileceği için geçerli (alış <= satış, birbirine yakın) ilk eşleşme alınır.
function fiyatBul(metin, etiket, adet) {
    const etiketRe = new RegExp(etiket, 'g');
    let m;
    while ((m = etiketRe.exec(metin)) !== null) {
        const parca = metin.slice(m.index + m[0].length, m.index + m[0].length + 160);
        const bulunan = [...parca.matchAll(new RegExp(FIYAT, 'g'))];
        if (bulunan.length < adet || bulunan[0].index > 100) continue;
        const f = bulunan.slice(0, adet).map(x => sayi(x[0]));
        if (adet === 2 && !(f[0] <= f[1] && f[0] > f[1] * 0.8)) continue;
        return f;
    }
    throw new Error(`Fiyat bulunamadı: ${etiket} - sayfa yapısı değişmiş olabilir`);
}

function altinAyristir(metin) {
    const t = metin.toLocaleUpperCase('tr-TR');
    const [gram24a, gram24s] = fiyatBul(t, '24 AYAR', 2);
    const [gram22a, gram22s] = fiyatBul(t, '22 AYAR', 2);
    const [ayar14s] = fiyatBul(t, '14 AYAR', 1);
    const [beslia, beslis] = fiyatBul(t, 'BEŞLİ', 2);
    const [ataa, atas] = fiyatBul(t, 'TAM \\(ATA\\)', 2);
    const [yarima, yarims] = fiyatBul(t, 'YARIM', 2);
    const [ceyreka, ceyreks] = fiyatBul(t, 'ÇEYREK', 2);
    const [gram24_1g_a, gram24_1g_s] = fiyatBul(t, 'GRAM ALTIN', 2);
    return {
        gram24a, gram24s, gram22a, gram22s, ceyreka, ceyreks, yarima, yarims,
        ataa, atas, beslia, beslis, ayar14s, gram24_1g_a, gram24_1g_s,
        altinKaynak: 'ekeo.com.tr'
    };
}

// ekeo.com.tr fiyatları sayfa açıldıktan sonra JavaScript ile yüklüyor; düz fetch
// yalnızca "Fiyatlar yükleniyor" görür. Bu yüzden sayfa başsız Chrome ile açılır
// (GitHub'ın ubuntu-latest makinesinde hazır kuruludur).
async function sayfayiTarayicidaAc(url) {
    const { stdout } = await promisify(execFile)(process.env.CHROME_BIN || 'google-chrome', [
        '--headless=new', '--disable-gpu', '--virtual-time-budget=20000', '--dump-dom', url
    ], { timeout: 60000, maxBuffer: 20 * 1024 * 1024 });
    return stdout;
}

async function altinGetir() {
    return altinAyristir(duzMetin(await sayfayiTarayicidaAc('https://ekeo.com.tr/')));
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

async function calistir() {
    const sonuc = {};

    const [altinSonuc, dovizSonuc, piyasaSonuc] = await Promise.allSettled([
        altinGetir(), dovizGetir(), piyasaGetir()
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
