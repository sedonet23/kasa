// kasam-altin-api — fiyatları istek geldiği anda api.ekeo.com.tr'den okur.
const KAYNAK = 'https://api.ekeo.com.tr/api/prices';

// ekeo kimliği -> [alış alanı, satış alanı]
const ALANLAR = {
  '24_AYAR': ['gram24a', 'gram24s'],
  '22_AYAR': ['gram22a', 'gram22s'],
  '14_AYAR': [null, 'ayar14s'],
  'BESLI': ['beslia', 'beslis'],
  'ATA': ['ataa', 'atas'],
  'YARIM': ['yarima', 'yarims'],
  'CEYREK': ['ceyreka', 'ceyreks'],
  'GRAM_24': ['gram24_1g_a', 'gram24_1g_s']
};

export default {
  async fetch() {
    const basliklar = {
      'Access-Control-Allow-Origin': '*',
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    };
    try {
      // ekeo'yu yormamak için yanıt 30 saniye önbellekte tutulur.
      const r = await fetch(KAYNAK, {
        headers: { 'Accept': 'application/json' },
        cf: { cacheTtlByStatus: { '200-299': 30 }, cacheEverything: true }
      });
      if (!r.ok) throw new Error(`ekeo HTTP ${r.status}`);
      const veri = await r.json();

      const sonuc = { altinKaynak: 'api.ekeo.com.tr', guncellemeZamani: veri.updatedAt };
      for (const [id, [alis, satis]] of Object.entries(ALANLAR)) {
        const urun = (veri.prices || []).find(p => p.id === id);
        if (!urun || !(urun.sell > 0) || (alis && !(urun.buy > 0))) {
          throw new Error(`Eksik fiyat: ${id}`);
        }
        if (alis) sonuc[alis] = urun.buy;
        sonuc[satis] = urun.sell;
      }
      return new Response(JSON.stringify(sonuc), { headers: basliklar });
    } catch (e) {
      return new Response(JSON.stringify({ hata: e.message }), { status: 502, headers: basliklar });
    }
  }
};
