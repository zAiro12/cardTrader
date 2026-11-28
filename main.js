const API_BASE = ((window.APP_CONFIG && window.APP_CONFIG.apiBase) || '').replace(/\/+$/, '');
const BUILD_VERSION = (window.APP_CONFIG && window.APP_CONFIG.buildVersion) || '';

const VIEW_KEY = 'cardtrader-view';
const CARD_CACHE_KEY = 'cardtrader-scryfall-v3';
const WISHLIST_KEY = 'cardtrader-wishlist-v1';
const SEARCH_STATE_KEY = 'cardtrader-search-v1';
const RARITY_ORDER = ['C', 'U', 'R', 'M', 'L'];
const OTHER_RARITY = 'Altro';
const VIEW_FIELDS = [
  'filter', 'q', 'sort', 'dir', 'groupBy', 'collapsed',
  'rarityFilter', 'expansionFilter', 'colorFilter',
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
    rarityFilter: '', expansionFilter: '', colorFilter: '',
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
          if (aPrice === null || bPrice === null) return aPrice === bPrice ? 0 : aPrice === null ? 1 : -1;
          return aPrice - bPrice;
        });
      }
      return cards;
    },
    counts() { const c = {}; this.box.forEach(b => { const k = this.st(b).key; c[k] = (c[k] || 0) + 1; }); return c; },
    totalValue() {
      const t = this.box.reduce((s, b) => s + ((b.buyer_price && b.buyer_price.cents) || 0) * this.qty(b), 0);
      return (t / 100).toLocaleString('it-IT', { style: 'currency', currency: 'EUR' });
    },
    groups() {
      const fmt = c => (c / 100).toLocaleString('it-IT', { style: 'currency', currency: 'EUR' });
      const mk = (key, label, items) => ({ key, label, items,
        total: fmt(items.reduce((s, b) => s + ((b.buyer_price && b.buyer_price.cents) || 0) * this.qty(b), 0)) });
      if (!this.groupBy) return [mk('all', '', this.shown)];
      const m = new Map();
      this.shown.forEach(b => {
        const k = this.groupBy === 'status' ? this.st(b).key
          : this.groupBy === 'rarity' ? this.rarityKey(b)
          : this.groupBy === 'color' ? this.colorGroup(b)
          : ((b.seller && b.seller.username) || 'Sconosciuto');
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
        const label = k => k === 'multicolor' ? 'Multicolore' : k === 'other' ? 'Altro' : this.colorLabel(k);
        return order.filter(k => m.has(k)).map(k => mk(k, label(k), m.get(k)));
      }
      return [...m].sort((a, b) => b[1].length - a[1].length).map(([k, v]) => mk(k, k, v));
    },
    sellers() {
      return [...new Set(this.box.map(b => b.seller && b.seller.username).filter(Boolean))].sort();
    },
    rarities() {
      const present = new Set(this.box.map(b => this.rarityKey(b)));
      return [...RARITY_ORDER, OTHER_RARITY].filter(r => present.has(r));
    },
    expansions() {
      return [...new Set(this.box.map(b => this.expName(b)).filter(Boolean))]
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
        const esc = v => `"${String(v).replace(/"/g, '""')}"`;
        return [e.withExp ? 'quantity,name,expansion' : 'quantity,name',
          ...this.exportRows.map(r => [r.qty, esc(r.name), ...(e.withExp ? [esc(r.exp)] : [])].join(','))].join('\n');
      }
      return this.exportRows.map(r => `${r.qty} ${r.name}${e.withExp && r.exp ? ` (${r.exp})` : ''}`).join('\n');
    },
    shown() {
      const q = this.q.toLowerCase();
      let l = this.box.filter(b => (this.filter === 'all' || this.st(b).key === this.filter) &&
        (!this.rarityFilter || this.rarityKey(b) === this.rarityFilter) &&
        (!this.expansionFilter || this.expName(b) === this.expansionFilter) &&
        (!this.colorFilter || this.cardColors(b).includes(this.colorFilter)) &&
        (!q || [b.name, this.expName(b), this.rarityName(b), b.seller && b.seller.username]
          .join(' ').toLowerCase().includes(q)));
      const s = this.sort, dir = this.dir;
      const t = x => (x ? new Date(x).getTime() : null);
      const order = k => this.STATUSES.findIndex(x => x.key === k);
      const val = b =>
        s === 'name' ? (b.name || '').toLowerCase() :
        s === 'seller' ? ((b.seller && b.seller.username) || '').toLowerCase() :
        s === 'exp' ? this.expName(b).toLowerCase() :
        s === 'price' ? ((b.buyer_price && b.buyer_price.cents) || 0) :
        s === 'qty' ? this.qty(b) :
        s === 'status' ? order(this.st(b).key) :
        s === 'eta' ? t(b.estimated_arrived_at) :
        s === 'arrived' ? t(b.arrived_at) : t(b.paid_at);
      return l.slice().sort((a, b) => {
        const x = val(a), y = val(b);
        if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
        return (typeof x === 'string' ? x.localeCompare(y) : x - y) * dir;
      });
    }
  },
  methods: {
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
        this.loadCardTraderPrices(cards, this.searchRequestId);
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
      const decoded = atob((value + padding).replace(/-/g, '+').replace(/_/g, '/'));
      return Uint8Array.from(decoded, character => character.charCodeAt(0));
    },
    async installApp() {
      if (!this.installPrompt) return;
      await this.installPrompt.prompt();
      await this.installPrompt.userChoice;
      this.installPrompt = null;
      this.canInstall = false;
    },
    st(b) {
      const k = b.cancelled_at ? 'cancelled' : b.return_to_seller ? 'returned' : b.arrived_at ? 'arrived'
        : b.presale ? 'presale' : 'incoming';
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
      for (const source of sources) {
        const value = source.rarity || source.rarity_name || source.mtg_rarity;
        if (value) {
          const rarity = (value.name || value).toString().trim().toLowerCase();
          if (/\bland\b/.test(rarity)) return 'L';
          if (rarity === 'common') return 'C';
          if (rarity === 'uncommon') return 'U';
          if (rarity === 'rare') return 'R';
          if (rarity === 'mythic' || rarity === 'mythic rare' || rarity === 'mythicrare') return 'M';
          return (value.name || value).toString();
        }
      }
      return '';
    },
    rarityKey(b) {
      const rarity = this.rarityName(b);
      return RARITY_ORDER.includes(rarity) ? rarity : OTHER_RARITY;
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
        for (let i = 0; i < ids.length; i += 75) {
          const r = await fetch('https://api.scryfall.com/cards/collection', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ identifiers: ids.slice(i, i + 75).map(id => ({ id })) }),
          });
          if (!r.ok) throw new Error('Scryfall ' + r.status);
          const j = await r.json();
          (j.data || []).forEach(card => {
            const face = (card.card_faces || [])[0] || {};
            info[card.id] = { mana: card.mana_cost || face.mana_cost || '', type: card.type_line || face.type_line || '',
              ci: (card.produced_mana || card.color_identity || []).join('') };
          });
          (j.not_found || []).forEach(card => { if (card.id) info[card.id] = { mana: '', type: '', ci: '' }; });
          if (i + 75 < ids.length) await new Promise(resolve => setTimeout(resolve, 150));
        }
        this.cardInfo = info;
        try { localStorage.setItem(CARD_CACHE_KEY, JSON.stringify(info)); } catch (e) { /* storage non disponibile */ }
      } catch (e) { console.warn('Costo di mana non disponibile:', e); }
      this.cardInfoLoading = false;
    },
    // Posizione del simbolo nella tavola Mana.svg (celle da 105px, scala 0.2 → passo 21px)
    manaSprite(token) {
      const pos = (col, row) => `${col * -21}px ${row * -21}px`;
      const colors = 'WUBRG';
      const hybrids = ['W/U', 'W/B', 'U/B', 'U/R', 'B/R', 'B/G', 'R/W', 'R/G', 'G/W', 'G/U'];
      if (/^\d+$/.test(token)) {
        const n = Number(token);
        if (n <= 9) return pos(n, 0);
        if (n <= 19) return pos(n - 10, 1);
        return n === 20 ? pos(0, 2) : null;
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
    manaSymbols(b) {
      const sources = [b.blueprint, b.card, b.properties, b].filter(value => value && typeof value === 'object');
      let cost = (this.cardInfo[b.scryfall_id] || {}).mana || undefined;
      for (const source of cost ? [] : sources) {
        for (const key of ['mana_cost', 'mtg_mana_cost', 'manaCost', 'casting_cost', 'castingCost']) {
          if (source[key] !== undefined && source[key] !== null && source[key] !== '') {
            cost = source[key];
            break;
          }
        }
        if (cost !== undefined) break;
      }
      if (Array.isArray(cost)) cost = cost.map(value =>
        value && typeof value === 'object' ? value.value || value.name || value.symbol || '' : value).join('');
      else if (cost && typeof cost === 'object') cost = cost.value || cost.name || cost.symbol || '';
      if (typeof cost !== 'string' && b.properties && b.properties.mtg_card_colors === 'L') {
        const produced = (this.cardInfo[b.scryfall_id] || {}).ci;
        if (produced) cost = produced.split('').map(c => `{${c}}`).join('');
      }
      if (typeof cost !== 'string') return [];

      const tokens = cost.match(/\{([^}]+)\}|[0-9]+|[WUBRGCXYZTS]/gi) || [];
      return tokens.map((raw, index) => {
        const token = (raw[0] === '{' ? raw.slice(1, -1) : raw).toUpperCase();
        return { key: `${index}-${token}`, label: token, position: this.manaSprite(token) };
      });
    },
    cardColors(b) {
      const sources = [b, b.blueprint, b.card, b.properties].filter(value => value && typeof value === 'object');
      let raw;
      // Per le terre CardTrader indica solo "L": il colore è il mana prodotto secondo Scryfall
      if (b.properties && b.properties.mtg_card_colors === 'L') {
        const info = this.cardInfo[b.scryfall_id];
        if (!info || info.ci === undefined) return [];
        raw = info.ci || 'C';
      }
      for (const source of raw !== undefined ? [] : sources) {
        for (const key of ['colors', 'mana_colors', 'mtg_colors', 'color_identity', 'color', 'mana_color', 'mtg_color']) {
          if (source[key] !== undefined && source[key] !== null) {
            raw = source[key];
            break;
          }
        }
        if (raw !== undefined) break;
      }
      if (raw === undefined) return [];

      const values = [];
      const collect = value => {
        if (Array.isArray(value)) {
          value.forEach(collect);
        } else if (value && typeof value === 'object') {
          if (value.name || value.value) collect(value.name || value.value);
          else Object.entries(value).forEach(([key, enabled]) => { if (enabled) collect(key); });
        } else if (typeof value === 'string') {
          value.split(/[,/|;]/).forEach(part => {
            const p = part.trim().toLowerCase();
            if (/^[wubrgc]{2,5}$/.test(p)) values.push(...p);
            else values.push(p);
          });
        }
      };
      collect(raw);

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
        this.loadCardInfo();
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
