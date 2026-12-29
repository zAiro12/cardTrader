function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}

const API_BASE = stripTrailingSlashes((window.APP_CONFIG && window.APP_CONFIG.apiBase) || '');
const BUILD_VERSION = (window.APP_CONFIG && window.APP_CONFIG.buildVersion) || '';

const VIEW_KEY = 'cardtrader-view';
const CARD_CACHE_KEY = 'cardtrader-scryfall-v3';
const WISHLIST_KEY = 'cardtrader-wishlist-v1';
const SEARCH_STATE_KEY = 'cardtrader-search-v1';
const POKEMON_CACHE_KEY = 'cardtrader-pokemon-v2';
const lookupPokemon = PokemonCards.createLookup((url, options) => fetch(url, options));
let pokemonRetryAt = 0;
const RARITY_ORDER = new Set(['C', 'U', 'R', 'M', 'L']);
const OTHER_RARITY = 'Altro';
const VIEW_FIELDS = [
  'filter', 'q', 'sort', 'dir', 'groupBy', 'collapsed',
  'rarityFilter', 'expansionFilter', 'colorFilter', 'gameFilter',
];
const SEARCH_STATE_FIELDS = [
  'activePage', 'searchMode', 'searchQuery', 'searchResults',
  'searchAttempted', 'searchNextPage', 'searchTotal',
  'searchSet', 'searchTreatment', 'searchRarity', 'searchColor',
  'searchLanguage', 'searchFoil', 'searchSort',
];
let searchSaveTimer = null;

Vue.createApp({
  data: () => ({ orders: [], order: null, idInput: '', error: '', loading: false, lastUpdate: '',
    activePage: 'orders', searchMode: 'results',
    searchQuery: '', searchResults: [], wishlist: [], searchError: '',
    searchLoading: false, searchLoadingMore: false, searchAttempted: false,
    searchNextPage: '', searchTotal: 0,
    searchRequestId: 0,
    cardSets: [], searchSet: '', searchTreatment: '', searchRarity: '',
    searchColor: '', searchLanguage: '', searchFoil: '', searchSort: 'released',
    cardTraderLoading: false, cardTraderLoaded: 0, cardTraderPending: 0, searchPriceError: '',
    buildVersion: BUILD_VERSION,
    canInstall: false, installPrompt: null,
    notificationSupported: 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window,
    notificationsEnabled: false, notificationBusy: false, notificationMessage: '', notificationError: false,
    pushServerReady: false,
    box: [], boxError: '', boxLoading: false, busy: false, boxLoaded: false,
    cardInfo: {}, cardInfoLoading: false,
    groupBy: '', filter: 'all', q: '', sort: 'paid', dir: -1, collapsed: {}, open: null,
    rarityFilter: '', expansionFilter: '', colorFilter: '', gameFilter: '',
    gameNames: {}, pokemonInfo: {}, pokemonLoading: false,
    showExport: false,
    exp: { status: 'all', seller: '', q: '', format: 'text', withExp: false, merge: true, copied: false },
    COLORS: [
      { key: 'red', label: 'Rosso' },
      { key: 'green', label: 'Verde' },
      { key: 'blue', label: 'Blu' },
      { key: 'white', label: 'Bianco' },
      { key: 'black', label: 'Nero' },
      { key: 'colorless', label: 'Incolore' },
    ],
    STATUSES: [
      { key: 'presale', label: 'Prevendita', color: '#7c3aed' },
      { key: 'incoming', label: 'In arrivo', color: '#d97706' },
      { key: 'arrived', label: 'Arrivato in box', color: '#16a34a' },
      { key: 'returned', label: 'Reso', color: '#6b7280' },
      { key: 'cancelled', label: 'Annullato', color: '#dc2626' }] }),
  created() {
    try { this.cardInfo = JSON.parse(localStorage.getItem(CARD_CACHE_KEY) || '{}') || {}; } catch (e) { /* cache non valida: ignorata */ }
    try { this.pokemonInfo = JSON.parse(localStorage.getItem(POKEMON_CACHE_KEY) || '{}') || {}; } catch (e) { /* cache non valida: ignorata */ }
    try {
      const saved = JSON.parse(localStorage.getItem(WISHLIST_KEY) || '[]');
      this.wishlist = Array.isArray(saved) ? saved.filter(card => card && card.id && card.name) : [];
    } catch (e) { /* lista acquisti non valida: ignorata */ }
    this.$watch('wishlist', value => {
      try { localStorage.setItem(WISHLIST_KEY, JSON.stringify(value)); } catch (e) {
        this.searchError = 'Impossibile salvare la lista acquisti: lo spazio del browser non è disponibile.';
      }
    }, { deep: true });
    try {
      const saved = JSON.parse(localStorage.getItem(SEARCH_STATE_KEY) || '{}');
      SEARCH_STATE_FIELDS.forEach(key => {
        if (saved[key] !== undefined) this[key] = saved[key];
      });
      if (!Array.isArray(this.searchResults)) this.searchResults = [];
      if (!['orders', 'search'].includes(this.activePage)) this.activePage = 'orders';
      if (!['results', 'wishlist'].includes(this.searchMode)) this.searchMode = 'results';
    } catch (e) { /* ricerca salvata non valida: ignorata */ }
    SEARCH_STATE_FIELDS.forEach(key => this.$watch(key, this.saveSearchState, { deep: true }));
    try {
      const s = JSON.parse(localStorage.getItem(VIEW_KEY) || '{}');
      VIEW_FIELDS.forEach(k => { if (s[k] !== undefined) this[k] = s[k]; });
    } catch (e) { /* preferenze non valide: ignorate */ }
    VIEW_FIELDS.forEach(k => this.$watch(k, () => {
      const o = {}; VIEW_FIELDS.forEach(f => { o[f] = this[f]; });
      try { localStorage.setItem(VIEW_KEY, JSON.stringify(o)); } catch (e) { /* storage non disponibile */ }
    }, { deep: true }));
  },
  mounted() {
    this.loadList();
    this.loadGames();
    this.loadBox();
    this.loadCardSets();
    setInterval(() => this.loadBox(true), 5000);
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('service-worker.js')
        .then(() => this.refreshNotifications())
        .catch(error => {
          console.error('Registrazione della modalità offline non riuscita:', error);
          this.notificationError = true;
          this.notificationMessage = 'Impossibile preparare il servizio notifiche.';
        });
    }
    window.addEventListener('beforeinstallprompt', event => {
      event.preventDefault();
      this.installPrompt = event;
      this.canInstall = true;
    });
    window.addEventListener('appinstalled', () => {
      this.installPrompt = null;
      this.canInstall = false;
    });
    window.addEventListener('beforeunload', () => this.saveSearchStateNow());
  },
  computed: {
    displayedCards() {
      const cards = this.searchMode === 'wishlist' ? this.wishlist : this.searchResults;
      if (this.searchSort === 'name') return cards.slice().sort((a, b) => a.name.localeCompare(b.name, 'it'));
      if (this.searchSort === 'price') {
        return cards.slice().sort((a, b) => {
          const aPrice = this.cardTraderPriceValue(a);
          const bPrice = this.cardTraderPriceValue(b);
          if (aPrice === null && bPrice === null) return 0;
          if (aPrice === null) return 1;
          if (bPrice === null) return -1;
          return aPrice - bPrice;
        });
      }
      return cards;
    },
    counts() { const c = {}; this.gameItems.forEach(b => { const k = this.st(b).key; c[k] = (c[k] || 0) + 1; }); return c; },
    totalValue() { return this.itemsValue(this.gameItems); },
    boxValue() { return this.itemsValue(this.box); },
    games() {
      const m = new Map();
      this.box.forEach(b => {
        const key = this.gameKey(b);
        if (!m.has(key)) m.set(key, []);
        m.get(key).push(b);
      });
      return [...m].map(([key, items]) => ({ key, label: this.gameLabel(items[0]), count: items.length, total: this.itemsValue(items) }))
        .sort((a, b) => b.count - a.count);
    },
    activeGame() { return this.games.some(g => g.key === this.gameFilter) ? this.gameFilter : ''; },
    gameItems() { return this.activeGame ? this.box.filter(b => this.gameKey(b) === this.activeGame) : this.box; },
    showManaColors() {
      return !this.activeGame || this.gameItems.some(b => /magic/i.test(this.gameLabel(b)));
    },
    groups() {
      const fmt = c => (c / 100).toLocaleString('it-IT', { style: 'currency', currency: 'EUR' });
      const mk = (key, label, items) => ({ key, label, items,
        total: fmt(items.reduce((s, b) => s + ((b.buyer_price && b.buyer_price.cents) || 0) * this.qty(b), 0)) });
      if (!this.groupBy) return [mk('all', '', this.shown)];
      const m = new Map();
      this.shown.forEach(b => {
        const k = this.groupKey(b);
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(b);
      });
      if (this.groupBy === 'status')
        return this.STATUSES.filter(s => m.has(s.key)).map(s => mk(s.key, s.label, m.get(s.key)));
      if (this.groupBy === 'rarity') {
        const names = { C: 'Common (C)', U: 'Uncommon (U)', R: 'Rara (R)', M: 'Mythic (M)', L: 'Land (L)', [OTHER_RARITY]: 'Altro' };
        return [...RARITY_ORDER, OTHER_RARITY].filter(k => m.has(k)).map(k => mk(k, names[k], m.get(k)));
      }
      if (this.groupBy === 'color') {
        const order = [...this.COLORS.map(c => c.key), 'multicolor', 'other'];
        const label = k => this.groupLabel(k);
        return order.filter(k => m.has(k)).map(k => mk(k, label(k), m.get(k)));
      }
      return [...m].sort((a, b) => b[1].length - a[1].length).map(([k, v]) => mk(k, k, v));
    },
    sellers() {
      return [...new Set(this.box.map(b => b.seller && b.seller.username).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b, 'it'));
    },
    rarities() {
      const present = new Set(this.gameItems.map(b => this.rarityKey(b)));
      return [...RARITY_ORDER, OTHER_RARITY].filter(r => present.has(r));
    },
    expansions() {
      return [...new Set(this.gameItems.map(b => this.expName(b)).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b, 'it'));
    },
    exportRows() {
      const e = this.exp, q = e.q.toLowerCase();
      const out = this.box
        .filter(b => (e.status === 'all' || this.st(b).key === e.status) &&
          (!e.seller || (b.seller && b.seller.username) === e.seller) &&
          (!q || [b.name, this.expName(b), b.seller && b.seller.username].join(' ').toLowerCase().includes(q)))
        .map(b => ({ qty: this.qty(b), name: b.name || '', exp: this.expName(b) }));
      if (!e.merge) return out;
      const m = new Map();
      out.forEach(r => {
        const k = r.name + '|' + r.exp;
        if (m.has(k)) m.get(k).qty += r.qty; else m.set(k, { ...r });
      });
      return [...m.values()];
    },
    exportTotal() { return this.exportRows.reduce((s, r) => s + r.qty, 0); },
    exportOutput() {
      const e = this.exp;
      if (e.format === 'csv') {
        const esc = v => `"${String(v).replaceAll('"', '""')}"`;
        return [e.withExp ? 'quantity,name,expansion' : 'quantity,name',
          ...this.exportRows.map(r => [r.qty, esc(r.name), ...(e.withExp ? [esc(r.exp)] : [])].join(','))].join('\n');
      }
      return this.exportRows.map(r => {
        const expansion = e.withExp && r.exp ? ` (${r.exp})` : '';
        return `${r.qty} ${r.name}${expansion}`;
      }).join('\n');
    },
    shown() {
      const q = this.q.toLowerCase();
      let l = this.gameItems.filter(b => (this.filter === 'all' || this.st(b).key === this.filter) &&
        (!this.rarityFilter || this.rarityKey(b) === this.rarityFilter) &&
        (!this.expansionFilter || this.expName(b) === this.expansionFilter) &&
        (!this.colorFilter || this.cardColors(b).includes(this.colorFilter)) &&
        (!q || [b.name, this.expName(b), this.rarityName(b), b.seller && b.seller.username]
          .join(' ').toLowerCase().includes(q)));
      return l.slice().sort((a, b) => {
        const x = this.sortValue(a);
        const y = this.sortValue(b);
        if (x === null && y === null) return 0;
        if (x === null) return 1;
        if (y === null) return -1;
        const result = typeof x === 'string' ? x.localeCompare(y, 'it') : x - y;
        return result * this.dir;
      });
    }
  },
  methods: {
    itemsValue(items) {
      const cents = items.reduce((s, b) => s + ((b.buyer_price && b.buyer_price.cents) || 0) * this.qty(b), 0);
      return (cents / 100).toLocaleString('it-IT', { style: 'currency', currency: 'EUR' });
    },
    gameKey(b) { return b.game_id == null ? 'unknown' : String(b.game_id); },
    gameLabel(b) {
      if (this.gameNames[b.game_id]) return this.gameNames[b.game_id];
      const keys = Object.keys(b.properties || {});
      if (keys.some(key => key.startsWith('pokemon_'))) return 'Pokémon';
      if (keys.some(key => key.startsWith('mtg_'))) return 'Magic: the Gathering';
      return b.game_id == null ? 'Altro' : `Gioco ${b.game_id}`;
    },
    selectGame(key) {
      this.gameFilter = this.gameFilter === key ? '' : key;
      this.rarityFilter = '';
      this.expansionFilter = '';
      this.colorFilter = '';
    },
    async loadGames() {
      try {
        const j = await this.api('/games');
        const list = Array.isArray(j) ? j : (j.array || j.games || []);
        this.gameNames = Object.fromEntries(list.map(game => [game.id, game.display_name || game.name]));
        void this.loadPokemonInfo();
      } catch (e) { console.warn('Elenco giochi CardTrader non disponibile:', e); }
    },
    isPokemon(b) { return /pok[eé]mon/i.test(this.gameLabel(b)); },
    pokemonQuery(b) {
      return { name: b.name || '', expansion: this.expName(b), number: (b.properties && b.properties.collector_number) || '' };
    },
    pokemonKey(b) { return Object.values(this.pokemonQuery(b)).join('|'); },
    pokemonVariant(b) {
      if (!this.isPokemon(b)) return '';
      const info = this.pokemonInfo[this.pokemonKey(b)];
      return PokemonCards.variant(b.name, info && info.category);
    },
    pokemonEnergies(b) {
      if (!this.isPokemon(b)) return [];
      const info = this.pokemonInfo[this.pokemonKey(b)];
      return ((info && info.types) || []).map(type => PokemonCards.ENERGIES[type]).filter(Boolean);
    },
    pokemonTrainer(b) {
      if (!this.isPokemon(b)) return null;
      const info = this.pokemonInfo[this.pokemonKey(b)];
      return (info && PokemonCards.TRAINERS[info.trainerType]) || null;
    },
    async loadPokemonInfo() {
      if (this.pokemonLoading || Date.now() < pokemonRetryAt) return;
      const pending = new Map(this.box.filter(b => this.isPokemon(b) && !this.pokemonInfo[this.pokemonKey(b)])
        .map(b => [this.pokemonKey(b), this.pokemonQuery(b)]));
      if (!pending.size) return;
      this.pokemonLoading = true;
      try {
        for (const [key, query] of pending) {
          this.pokemonInfo[key] = await lookupPokemon(query);
        }
      } catch (e) {
        pokemonRetryAt = Date.now() + 60_000;
        console.warn('Tipo di energia Pokémon non disponibile:', e);
      }
      try { localStorage.setItem(POKEMON_CACHE_KEY, JSON.stringify(this.pokemonInfo)); } catch (e) { /* storage non disponibile */ }
      this.pokemonLoading = false;
    },
    groupKey(item) {
      if (this.groupBy === 'status') return this.st(item).key;
      if (this.groupBy === 'rarity') return this.rarityKey(item);
      if (this.groupBy === 'color') return this.colorGroup(item);
      return (item.seller && item.seller.username) || 'Sconosciuto';
    },
    groupLabel(key) {
      if (key === 'multicolor') return 'Multicolore';
      if (key === 'other') return 'Altro';
      return this.colorLabel(key);
    },
    sortValue(item) {
      const toTimestamp = value => value ? new Date(value).getTime() : null;
      if (this.sort === 'name') return (item.name || '').toLowerCase();
      if (this.sort === 'seller') return ((item.seller && item.seller.username) || '').toLowerCase();
      if (this.sort === 'exp') return this.expName(item).toLowerCase();
      if (this.sort === 'price') return (item.buyer_price && item.buyer_price.cents) || 0;
      if (this.sort === 'qty') return this.qty(item);
      if (this.sort === 'status') return this.STATUSES.findIndex(status => status.key === this.st(item).key);
      if (this.sort === 'eta') return toTimestamp(item.estimated_arrived_at);
      if (this.sort === 'arrived') return toTimestamp(item.arrived_at);
      return toTimestamp(item.paid_at);
    },
    saveSearchState() {
      clearTimeout(searchSaveTimer);
      searchSaveTimer = setTimeout(() => this.saveSearchStateNow(), 200);
    },
    saveSearchStateNow() {
      clearTimeout(searchSaveTimer);
      const state = {};
      SEARCH_STATE_FIELDS.forEach(key => { state[key] = this[key]; });
      try {
        localStorage.setItem(SEARCH_STATE_KEY, JSON.stringify(state));
      } catch (error) {
        this.searchError = 'Ricerca troppo grande da salvare nel browser.';
      }
    },
    async loadCardSets() {
      try {
        const response = await fetch('https://api.scryfall.com/sets', {
          headers: { Accept: 'application/json' },
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.details || `Scryfall ha risposto con errore ${response.status}.`);
        this.cardSets = (payload.data || [])
          .filter(set => set.code && set.digital !== true &&
            !['token', 'memorabilia', 'minigame'].includes(set.set_type))
          .map(set => ({ code: set.code, name: set.name, released_at: set.released_at || '' }))
          .sort((a, b) => b.released_at.localeCompare(a.released_at));
      } catch (error) {
        console.warn('Espansioni Scryfall non disponibili:', error);
      }
    },
    buildScryfallQuery() {
      const parts = [this.searchQuery.trim() || '*'];
      if (this.searchSet) parts.push(`e:${this.searchSet}`);
      if (this.searchRarity) parts.push(`r:${this.searchRarity}`);
      if (this.searchColor) parts.push(`c:${this.searchColor}`);
      if (this.searchTreatment === 'borderless') parts.push('border:borderless');
      if (this.searchTreatment === 'fullart') parts.push('is:full');
      if (this.searchTreatment === 'showcase') parts.push('frame:showcase');
      if (this.searchTreatment === 'extendedart') parts.push('frame:extendedart');
      return parts.join(' ');
    },
    canSearchCards() {
      return this.searchQuery.trim().length >= 2 || Boolean(this.searchSet);
    },
    clearSearchFilters() {
      this.searchSet = '';
      this.searchTreatment = '';
      this.searchRarity = '';
      this.searchColor = '';
      this.searchLanguage = '';
      this.searchFoil = '';
      this.searchSort = 'released';
    },
    async searchCards(more = false) {
      if (this.searchLoading || this.searchLoadingMore) return;
      const nextPage = more ? this.searchNextPage : '';
      if (!more && !this.canSearchCards()) {
        this.searchError = 'Inserisci almeno due caratteri oppure scegli un’espansione.';
        return;
      }
      if (more && !nextPage) return;

      if (more) this.searchLoadingMore = true;
      else {
        this.searchRequestId += 1;
        this.searchLoading = true;
        this.searchResults = [];
        this.searchTotal = 0;
        this.cardTraderLoaded = 0;
        this.searchNextPage = '';
        this.searchAttempted = true;
      }
      this.searchError = '';
      this.searchPriceError = '';
      this.searchMode = 'results';

      try {
        const url = nextPage ||
          `https://api.scryfall.com/cards/search?q=${encodeURIComponent(this.buildScryfallQuery())}&unique=prints&order=released`;
        const response = await fetch(url, { headers: { Accept: 'application/json' } });
        const payload = await response.json().catch(() => ({}));
        if (response.status === 404) {
          this.searchResults = [];
          this.searchTotal = 0;
          this.searchNextPage = '';
          return;
        }
        if (!response.ok) {
          throw new Error(payload.details || `Scryfall ha risposto con errore ${response.status}.`);
        }
        const cards = (payload.data || []).map(card => this.normalizeSearchCard(card));
        this.searchResults = more ? [...this.searchResults, ...cards] : cards;
        this.searchTotal = payload.total_cards || this.searchResults.length;
        this.searchNextPage = payload.has_more ? payload.next_page : '';
        void this.loadCardTraderPrices(cards, this.searchRequestId);
      } catch (error) {
        this.searchError = `Ricerca non riuscita: ${error.message}`;
      } finally {
        this.searchLoading = false;
        this.searchLoadingMore = false;
      }
    },
    normalizeSearchCard(card) {
      const face = (card.card_faces || [])[0] || {};
      const prices = card.prices || {};
      return {
        id: card.id,
        name: card.name,
        mana_cost: card.mana_cost || face.mana_cost || '',
        type_line: card.type_line || face.type_line || '',
        rarity: card.rarity || '',
        set_name: card.set_name || '',
        set: card.set || '',
        collector_number: card.collector_number || '',
        image_normal: (card.image_uris && card.image_uris.normal) || (face.image_uris && face.image_uris.normal) || '',
        prices: {
          eur: prices.eur || '',
          eur_foil: prices.eur_foil || '',
          usd: prices.usd || '',
          usd_foil: prices.usd_foil || '',
        },
        scryfall_uri: card.scryfall_uri || `https://scryfall.com/card/${card.set}/${card.collector_number}`,
        cardtrader: null,
      };
    },
    async loadCardTraderPrices(cards, requestId) {
      if (!cards.length) return;
      const foil = this.searchFoil === '' ? null : this.searchFoil === 'foil';
      const language = this.searchLanguage;
      const groups = new Map();
      cards.forEach(card => {
        if (!groups.has(card.set)) groups.set(card.set, []);
        groups.get(card.set).push(card);
      });
      const batches = [];
      groups.forEach(group => {
        for (let index = 0; index < group.length; index += 24) {
          batches.push(group.slice(index, index + 24));
        }
      });
      this.cardTraderPending += batches.length;
      this.cardTraderLoading = true;

      await Promise.allSettled(batches.map(async batch => {
        try {
          const response = await fetch(API_BASE + '/api/cardtrader/prices', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
              cards: batch.map(card => ({ id: card.id, set: card.set })),
              language,
              foil,
            }),
          });
          const payload = await response.json().catch(() => ({}));
          if (requestId !== this.searchRequestId) return;
          if (!response.ok) throw new Error(payload.error || `CardTrader ha risposto con errore ${response.status}.`);
          const prices = payload.prices || {};
          this.searchResults = this.searchResults.map(card =>
            prices[card.id] ? { ...card, cardtrader: prices[card.id] } : card);
          this.wishlist = this.wishlist.map(card =>
            prices[card.id] ? { ...card, cardtrader: prices[card.id] } : card);
          this.cardTraderLoaded += Object.keys(prices).length;
          if (payload.issues && payload.issues.length) {
            this.searchPriceError = `Prezzi non disponibili per alcune stampe (${payload.issues.length}).`;
          }
        } catch (error) {
          if (requestId === this.searchRequestId) {
            this.searchPriceError = `Prezzi CardTrader non disponibili: ${error.message}`;
          }
        } finally {
          this.cardTraderPending = Math.max(0, this.cardTraderPending - 1);
          this.cardTraderLoading = this.cardTraderPending > 0;
        }
      }));
    },
    async refreshWishlistPrices() {
      if (!this.wishlist.length || this.cardTraderLoading) return;
      this.searchRequestId += 1;
      this.cardTraderLoaded = 0;
      this.searchPriceError = '';
      await this.loadCardTraderPrices(this.wishlist, this.searchRequestId);
    },
    isSavedCard(card) {
      return this.wishlist.some(saved => saved.id === card.id);
    },
    toggleSavedCard(card) {
      if (this.isSavedCard(card)) {
        this.wishlist = this.wishlist.filter(saved => saved.id !== card.id);
      } else {
        this.wishlist = [{ ...card }, ...this.wishlist];
      }
      this.searchError = '';
    },
    cardArtwork(card) {
      return card.image_normal || '';
    },
    searchPrice(card) {
      const market = card.cardtrader;
      if (!market) return this.cardTraderLoading ? 'Prezzo…' : 'Prezzo CT n/d';
      const amount = Number(market.cents) / 100;
      try {
        return amount.toLocaleString('it-IT', { style: 'currency', currency: market.currency || 'EUR' });
      } catch (error) {
        return `${amount.toLocaleString('it-IT', { minimumFractionDigits: 2 })} ${market.currency || ''}`.trim();
      }
    },
    cardTraderPriceValue(card) {
      return card.cardtrader && Number.isFinite(Number(card.cardtrader.cents))
        ? Number(card.cardtrader.cents)
        : null;
    },
    searchRarityLabel(card) {
      const labels = {
        common: 'Comune', uncommon: 'Non comune', rare: 'Rara',
        mythic: 'Mitica', special: 'Speciale', bonus: 'Bonus',
      };
      return labels[card.rarity] || card.rarity || 'Rarità n/d';
    },
    async refreshNotifications() {
      if (!this.notificationSupported) return;
      this.notificationError = false;
      try {
        const config = await this.api('/push/config');
        this.pushServerReady = config.enabled && Boolean(config.publicKey);
        if (!this.pushServerReady) {
          this.notificationMessage = 'Notifiche push non configurate sul server. Consulta le istruzioni nel README.';
          return;
        }
        const registration = await navigator.serviceWorker.ready;
        this.notificationsEnabled = Boolean(await registration.pushManager.getSubscription());
        this.notificationMessage = this.notificationsEnabled ? 'Notifiche attive su questo dispositivo.' : '';
      } catch (error) {
        this.notificationError = true;
        this.notificationMessage = error.message;
      }
    },
    async enableNotifications() {
      if (this.notificationBusy) return;
      this.notificationBusy = true;
      this.notificationError = false;
      try {
        const permission = Notification.permission === 'granted'
          ? 'granted' : await Notification.requestPermission();
        if (permission !== 'granted') throw new Error('Consenti le notifiche nelle impostazioni del browser per attivarle.');

        const config = await this.api('/push/config');
        if (!config.enabled || !config.publicKey) throw new Error('Notifiche push non configurate sul server.');

        const registration = await navigator.serviceWorker.ready;
        let subscription = await registration.pushManager.getSubscription();
        if (!subscription) {
          subscription = await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: this.decodeVapidKey(config.publicKey),
          });
        }
        const response = await fetch(API_BASE + '/api/push/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(subscription),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || `Errore ${response.status} durante l’attivazione.`);
        this.notificationsEnabled = true;
        this.notificationMessage = 'Notifiche attive su questo dispositivo.';
      } catch (error) {
        this.notificationError = true;
        this.notificationMessage = error.message;
      } finally {
        this.notificationBusy = false;
      }
    },
    async disableNotifications() {
      if (this.notificationBusy) return;
      this.notificationBusy = true;
      this.notificationError = false;
      try {
        const registration = await navigator.serviceWorker.ready;
        const subscription = await registration.pushManager.getSubscription();
        if (subscription) {
          const response = await fetch(API_BASE + '/api/push/unsubscribe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpoint: subscription.endpoint }),
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.error || `Errore ${response.status} durante la disattivazione.`);
          await subscription.unsubscribe();
        }
        this.notificationsEnabled = false;
        this.notificationMessage = 'Notifiche disattivate su questo dispositivo.';
      } catch (error) {
        this.notificationError = true;
        this.notificationMessage = error.message;
      } finally {
        this.notificationBusy = false;
      }
    },
    decodeVapidKey(value) {
      const padding = '='.repeat((4 - value.length % 4) % 4);
      const decoded = atob((value + padding).replaceAll('-', '+').replaceAll('_', '/'));
      return Uint8Array.from(decoded, character => character.codePointAt(0));
    },
    async installApp() {
      if (!this.installPrompt) return;
      await this.installPrompt.prompt();
      await this.installPrompt.userChoice;
      this.installPrompt = null;
      this.canInstall = false;
    },
    st(b) {
      let k = 'incoming';
      if (b.cancelled_at) k = 'cancelled';
      else if (b.return_to_seller) k = 'returned';
      else if (b.arrived_at) k = 'arrived';
      else if (b.presale) k = 'presale';
      return this.STATUSES.find(s => s.key === k);
    },
    late(b) { return !b.arrived_at && !b.cancelled_at && !b.return_to_seller && b.estimated_arrived_at && new Date(b.estimated_arrived_at) < new Date(); },
    qty(b) { return b.quantity ? Object.values(b.quantity).reduce((a, n) => a + (+n || 0), 0) : 1; },
    expName(b) {
      const blueprint = b.blueprint || b.card || {};
      const expansion = b.expansion || blueprint.expansion;
      return ((expansion && expansion.name) || expansion || b.expansion_name || blueprint.expansion_name || '').toString();
    },
    rarityName(b) {
      const sources = [b, b.blueprint, b.card, b.properties].filter(value => value && typeof value === 'object');
      const info = this.cardInfo[b.scryfall_id] || {};
      const cardType = [info.type, ...sources.map(source => source.type_line || source.card_type || source.mtg_type || source.type || '')]
        .join(' ').toLowerCase();
      if (/\bland\b/.test(cardType) || (b.properties && b.properties.mtg_card_colors === 'L')) return 'L';
      const value = sources
        .map(source => source.rarity || source.rarity_name || source.mtg_rarity)
        .find(Boolean);
      return this.normalizeRarity(value);
    },
    normalizeRarity(value) {
      if (!value) return '';
      const text = (value.name || value).toString().trim();
      if (/\bland\b/i.test(text)) return 'L';
      const labels = { common: 'C', uncommon: 'U', rare: 'R', mythic: 'M', 'mythic rare': 'M', mythicrare: 'M' };
      return labels[text.toLowerCase()] || text;
    },
    rarityKey(b) {
      const rarity = this.rarityName(b);
      return RARITY_ORDER.has(rarity) ? rarity : OTHER_RARITY;
    },
    rarityLabel(b) {
      return ({ C: 'Common', U: 'Uncommon', R: 'Rara', M: 'Mythic', L: 'Land' })[this.rarityName(b)] || this.rarityName(b);
    },
    async loadCardInfo() {
      if (this.cardInfoLoading) return;
      const ids = [...new Set(this.box.map(b => b.scryfall_id).filter(id => id && !this.cardInfo[id]))];
      if (!ids.length) return;
      this.cardInfoLoading = true;
      try {
        const info = { ...this.cardInfo };
        await this.loadCardInfoBatch(ids, 0, info);
        this.cardInfo = info;
        try { localStorage.setItem(CARD_CACHE_KEY, JSON.stringify(info)); } catch (e) { /* storage non disponibile */ }
      } catch (e) { console.warn('Costo di mana non disponibile:', e); }
      this.cardInfoLoading = false;
    },
    async loadCardInfoBatch(ids, offset, info) {
      if (offset >= ids.length) return;
      const r = await fetch('https://api.scryfall.com/cards/collection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ identifiers: ids.slice(offset, offset + 75).map(id => ({ id })) }),
      });
      if (!r.ok) throw new Error('Scryfall ' + r.status);
      const j = await r.json();
      (j.data || []).forEach(card => {
        const face = (card.card_faces || [])[0] || {};
        info[card.id] = {
          mana: card.mana_cost || face.mana_cost || '',
          type: card.type_line || face.type_line || '',
          ci: (card.produced_mana || card.color_identity || []).join(''),
        };
      });
      (j.not_found || []).forEach(card => {
        if (card.id) info[card.id] = { mana: '', type: '', ci: '' };
      });
      const nextOffset = offset + 75;
      if (nextOffset < ids.length) {
        await new Promise(resolve => setTimeout(resolve, 150));
        await this.loadCardInfoBatch(ids, nextOffset, info);
      }
    },
    // Posizione del simbolo nella tavola Mana.svg (celle da 105px, scala 0.2 → passo 21px)
    manaSprite(token) {
      const pos = (col, row) => `${col * -21}px ${row * -21}px`;
      const colors = 'WUBRG';
      const hybrids = ['W/U', 'W/B', 'U/B', 'U/R', 'B/R', 'B/G', 'R/W', 'R/G', 'G/W', 'G/U'];
      if (/^\d+$/.test(token)) {
        return this.numericManaSprite(token, pos);
      }
      if (token.length === 1 && 'XYZ'.includes(token)) return pos('XYZ'.indexOf(token) + 1, 2);
      if (token.length === 1 && colors.includes(token)) return pos(colors.indexOf(token) + 4, 2);
      if (token === 'S') return pos(9, 2);
      let hybrid = hybrids.indexOf(token);
      if (hybrid < 0) hybrid = hybrids.indexOf(token.split('/').reverse().join('/'));
      if (hybrid >= 0) return pos(hybrid, 3);
      const twoColor = /^2\/([WUBRG])$/.exec(token);
      if (twoColor) return pos(colors.indexOf(twoColor[1]), 4);
      const phyrexian = /^([WUBRG])\/P$/.exec(token);
      if (phyrexian) return pos(colors.indexOf(phyrexian[1]) + 5, 4);
      return null;
    },
    numericManaSprite(token, pos) {
      const number = Number(token);
      if (number <= 9) return pos(number, 0);
      if (number <= 19) return pos(number - 10, 1);
      return number === 20 ? pos(0, 2) : null;
    },
    manaSymbols(b) {
      const sources = [b.blueprint, b.card, b.properties, b].filter(value => value && typeof value === 'object');
      let cost = (this.cardInfo[b.scryfall_id] || {}).mana || this.findManaCost(sources);
      if (typeof cost !== 'string' && b.properties && b.properties.mtg_card_colors === 'L') {
        const produced = (this.cardInfo[b.scryfall_id] || {}).ci;
        if (produced) cost = produced.split('').map(c => `{${c}}`).join('');
      }
      if (typeof cost !== 'string') return [];

      const tokens = cost.match(/\{[^{}]+\}|\d+|[WUBRGCXYZTS]/gi) || [];
      return tokens.map((raw, index) => {
        const token = (raw.startsWith('{') ? raw.slice(1, -1) : raw).toUpperCase();
        return { key: `${index}-${token}`, label: token, position: this.manaSprite(token) };
      });
    },
    findManaCost(sources) {
      const keys = ['mana_cost', 'mtg_mana_cost', 'manaCost', 'casting_cost', 'castingCost'];
      const value = sources
        .flatMap(source => keys.map(key => source[key]))
        .find(item => item !== undefined && item !== null && item !== '');
      if (!Array.isArray(value)) {
        if (value && typeof value === 'object') return value.value || value.name || value.symbol || '';
        return value;
      }
      return value.map(item => {
        if (item && typeof item === 'object') return item.value || item.name || item.symbol || '';
        return item;
      }).join('');
    },
    cardColors(b) {
      const sources = [b, b.blueprint, b.card, b.properties].filter(value => value && typeof value === 'object');
      const raw = this.rawCardColors(b, sources);
      if (raw === undefined) return [];

      const values = [];
      this.collectColorValues(raw, values);

      const aliases = {
        r: 'red', rosso: 'red', red: 'red',
        u: 'blue', blu: 'blue', blue: 'blue',
        g: 'green', verde: 'green', green: 'green',
        w: 'white', bianco: 'white', white: 'white',
        b: 'black', nero: 'black', black: 'black',
        c: 'colorless', incolore: 'colorless', colorless: 'colorless',
      };
      const colors = [...new Set(values.map(value => aliases[value]).filter(Boolean))];
      if (colors.length) return colors;
      return Array.isArray(raw) && raw.length === 0 ? ['colorless'] : [];
    },
    rawCardColors(b, sources) {
      if (b.properties && b.properties.mtg_card_colors === 'L') {
        const info = this.cardInfo[b.scryfall_id];
        return !info || info.ci === undefined ? undefined : info.ci || 'C';
      }
      const keys = ['colors', 'mana_colors', 'mtg_colors', 'color_identity', 'color', 'mana_color', 'mtg_color'];
      return sources
        .flatMap(source => keys.map(key => source[key]))
        .find(value => value !== undefined && value !== null);
    },
    collectColorValues(value, output) {
      if (Array.isArray(value)) {
        value.forEach(item => this.collectColorValues(item, output));
        return;
      }
      if (value && typeof value === 'object') {
        if (value.name || value.value) {
          this.collectColorValues(value.name || value.value, output);
          return;
        }
        Object.entries(value).forEach(([key, enabled]) => {
          if (enabled) this.collectColorValues(key, output);
        });
        return;
      }
      if (typeof value !== 'string') return;
      value.split(/[,/|;]/).forEach(part => {
        const color = part.trim().toLowerCase();
        if (/^[wubrgc]{2,5}$/.test(color)) output.push(...color);
        else output.push(color);
      });
    },
    colorGroup(b) {
      if (this.rarityKey(b) === OTHER_RARITY) return 'other';
      const colors = this.cardColors(b);
      return colors.length > 1 ? 'multicolor' : colors[0] || 'colorless';
    },
    colorLabel(key) {
      const color = this.COLORS.find(item => item.key === key);
      return color ? color.label : '';
    },
    async copyExport() {
      try {
        await navigator.clipboard.writeText(this.exportOutput);
        this.exp.copied = true; setTimeout(() => { this.exp.copied = false; }, 1500);
      } catch (e) { this.error = 'Copia non riuscita: ' + e.message; }
    },
    downloadExport() {
      const csv = this.exp.format === 'csv';
      const blob = new Blob([this.exportOutput], { type: csv ? 'text/csv;charset=utf-8' : 'text/plain;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'carte.' + (csv ? 'csv' : 'txt');
      a.click(); URL.revokeObjectURL(a.href);
    },
    d(x) { return x ? new Date(x).toLocaleDateString('it-IT') : '—'; },
    toggle(id) { this.open = this.open === id ? null : id; },
    async api(path) {
      const r = await fetch(API_BASE + '/api' + path);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`Errore ${r.status}: ${j.errors || j.error || ''}`);
      return j;
    },
    async loadList() {
      this.loading = true; this.error = '';
      try {
        const j = await this.api('/orders?sort=date.desc');
        this.orders = Array.isArray(j) ? j : (j.array || j.orders || []);
      } catch (e) { this.error = e.message; }
      this.loading = false;
    },
    async loadBox(silent) {
      if (this.boxLoading || this.busy) return;
      this.busy = true;
      if (silent !== true) { this.boxLoading = true; this.boxError = ''; }
      try {
        const j = await this.api('/ct0_box_items');
        this.box = Array.isArray(j) ? j : (j.array || j.ct0_box_items || j.items || []);
        this.boxLoaded = true;
        this.lastUpdate = new Date().toLocaleTimeString('it-IT');
        void this.loadCardInfo();
        if (!Object.keys(this.gameNames).length && silent !== true) void this.loadGames();
        void this.loadPokemonInfo();
      } catch (e) { if (silent !== true) this.boxError = e.message; }
      this.busy = false;
      this.boxLoading = false;
    },
    async loadOrder(id) {
      if (!id) return;
      this.error = '';
      try { this.order = await this.api('/orders/' + encodeURIComponent(id)); this.idInput = id; }
      catch (e) { this.error = e.message; this.order = null; }
    },
    name(u) { return u ? (u.username || u.name || '') : ''; },
    fmt(d) { return d ? new Date(d).toLocaleString('it-IT') : ''; },
    money(p) {
      if (p == null) return '';
      if (typeof p === 'object') return (p.formatted || (p.cents / 100) + ' ' + (p.currency || ''));
      return p;
    },
  },
}).mount('#app');
