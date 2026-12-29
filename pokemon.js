// Dati delle carte Pokémon: variante (ex / Mega), tipo di energia e di carta Allenatore (da TCGdex, CardTrader non li fornisce).
(function (root) {
  const API = 'https://api.tcgdex.net/v2/en';
  const ENERGIES = {
    Grass: { label: 'Erba', icon: 'grass', color: '#3b9a4c' },
    Fire: { label: 'Fuoco', icon: 'fire', color: '#e5533d' },
    Water: { label: 'Acqua', icon: 'water', color: '#3692dc' },
    Lightning: { label: 'Lampo', icon: 'electric', color: '#e3b30c' },
    Psychic: { label: 'Psico', icon: 'psychic', color: '#a558a0' },
    Fighting: { label: 'Lotta', icon: 'fighting', color: '#c0622f' },
    Darkness: { label: 'Oscurità', icon: 'dark', color: '#3d4a5c' },
    Metal: { label: 'Metallo', icon: 'steel', color: '#7d8e9d' },
    Fairy: { label: 'Folletto', icon: 'fairy', color: '#d9598f' },
    Dragon: { label: 'Drago', icon: 'dragon', color: '#9a8128' },
    Colorless: { label: 'Incolore', icon: 'normal', color: '#8f9294' },
  };
  const TRAINERS = {
    Item: { label: 'Strumento', icon: 'item' },
    Supporter: { label: 'Aiuto', icon: 'supporter' },
    Stadium: { label: 'Stadio', icon: 'stadium' },
    Tool: { label: 'Oggetto Pokémon', icon: 'tool' },
  };

  const normalize = value => String(value || '').normalize('NFD').toLowerCase()
    .replace(/^m /, 'mega ').replace(/[^a-z0-9]/g, '');
  const normalizeNumber = value => String(value || '').split('/')[0].trim().toLowerCase().replace(/^([a-z]*)0+(?=\d)/, '$1');

  function variant(name, category) {
    if (category && category !== 'Pokemon') return '';
    const text = String(name || '');
    const ex = /\bex\b/i.test(text);
    const mega = /^M /.test(text) || /\bMega\b/i.test(text);
    if (mega) return ex ? 'Mega ex' : 'Mega';
    return ex ? 'ex' : '';
  }

  function createLookup(fetcher) {
    const requests = new Map();
    function get(path) {
      if (!requests.has(path)) {
        const request = fetcher(API + path).then(response => {
          if (response.status === 404) return null;
          if (!response.ok) throw new Error('TCGdex ' + response.status);
          return response.json();
        });
        request.catch(() => requests.delete(path));
        requests.set(path, request);
      }
      return requests.get(path);
    }
    const detail = card => get('/cards/' + encodeURIComponent(card.id));
    const info = card => ({
      category: (card && card.category) || '',
      types: (card && card.types) || [],
      trainerType: (card && card.trainerType) || '',
    });

    async function findInSet(name, expansion, number) {
      const sets = await get('/sets') || [];
      const set = sets.find(item => normalize(item.name) === normalize(expansion));
      if (!set || !number) return null;
      const full = await get('/sets/' + encodeURIComponent(set.id));
      return ((full && full.cards) || []).find(card =>
        normalizeNumber(card.localId) === normalizeNumber(number) && normalize(card.name) === normalize(name));
    }

    return async function lookup({ name, expansion, number }) {
      const exact = await findInSet(name, expansion, number);
      if (exact) return info(await detail(exact));

      // Senza la stampa esatta si usa il nome, solo se le ristampe campionate concordano sul tipo.
      const prints = await get('/cards?name=eq:' + encodeURIComponent(name)) || [];
      const samples = [...new Set([prints[0], prints[Math.floor(prints.length / 2)], prints.at(-1)].filter(Boolean))];
      const found = (await Promise.all(samples.map(detail))).map(info);
      if (!found.length) return info(null);
      const same = key => found.every(item => String(item[key]) === String(found[0][key]));
      return {
        category: same('category') ? found[0].category : '',
        types: same('types') ? found[0].types : [],
        trainerType: same('trainerType') ? found[0].trainerType : '',
      };
    };
  }

  const api = { ENERGIES, TRAINERS, variant, createLookup };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PokemonCards = api;
})(typeof window === 'object' ? window : globalThis);
