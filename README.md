# Panou achiziții — documentație tehnică

Acest document explică cum e construit și găzduit tool-ul, unde e fiecare piesă, și cum se rezolvă problemele întâlnite frecvent. E scris ca oricine (tu, un programator nou, sau un AI) să poată prelua proiectul fără context în plus.

## 1. Ce este

O aplicație de comparare furnizori/prețuri, urmărire scumpiri, construire comenzi și verificare stoc din MoySklad, pentru achiziții. A pornit ca artifact în Claude.ai, apoi a fost migrată să funcționeze independent, online, cu date persistente și acces securizat.

## 2. Arhitectură — cele patru piese

| Piesă | Ce face | Unde locuiește |
|---|---|---|
| **Aplicația** (frontend) | Tot ce vezi și cu ce interacționezi — un singur fișier HTML+CSS+JS, fără framework | [`index.html`](index.html), găzduit static pe **GitHub Pages** |
| **Baza de date** | Ține toate datele (furnizori, produse, comenzi, setări) | **Supabase** (Postgres + Auth), proiect `panou-achizitii` |
| **Autentificare** | Login/parolă, resetare parolă | Tot Supabase (Supabase Auth) |
| **Proxy stocuri MoySklad** | Server mic care ține tokenul MoySklad ascuns și trimite aplicației doar cantități | **Cloudflare Worker**, cod în [`moysklad-proxy/worker.js`](moysklad-proxy/worker.js) |

Cele patru piese sunt complet independente — poți actualiza codul aplicației fără să atingi datele, poți schimba tokenul MoySklad fără să atingi aplicația, etc.

## 3. Linkuri și locații

- **Aplicația live**: https://iurcik343-netizen.github.io/panou-achizitii/
- **Repo GitHub** (codul sursă): https://github.com/iurcik343-netizen/panou-achizitii
- **Fișier local de lucru**: `C:\Users\AOC\Desktop\Proiect panou de achizitii\index.html` (aceeași aplicație, deschisă direct din disc — vorbește cu aceeași bază de date online)
- **Proiect Supabase**: `panou-achizitii`, organizația „Iurie - Sublime", URL `https://wijumzjsgjrzzipgdeyd.supabase.co`
- **Worker Cloudflare**: `moysklad-proxy`, URL `https://moysklad-proxy.iurcik343.workers.dev`

## 4. Cum se actualizează codul aplicației

1. Se editează [`index.html`](index.html) local.
2. Se testează local (deschis direct din disc, sau prin unealta de preview).
3. Se încarcă pe GitHub: repo → **Add file → Upload files** → tragi `index.html` → **Commit changes** (suprascrie automat).
4. GitHub Pages republică automat în ~1 minut, la același link.

> Notă din experiență: `git push` din linia de comandă a fost blocat constant de restricțiile locale de securitate din acest mediu de lucru — de-asta s-a folosit mereu upload manual prin interfața web GitHub. Dacă cineva lucrează din alt calculator/mediu fără această restricție, `git push` normal ar trebui să funcționeze la fel de bine.

Datele din Supabase **nu sunt afectate niciodată** de o actualizare de cod.

## 5. Supabase — bază de date și autentificare

### Schema — un rând "core" plus trei tabele pe entitate

Inițial, tot conținutul aplicației (furnizori, produse, comenzi, prețuri) era ținut ca **un singur obiect JSON**, într-un singur rând — simplu, dar nescalabil: la ~9500 produse urmărite și zeci de liste de preț (care păstrează rândurile originale pentru totdeauna, pentru unealta de reparare a prețurilor), documentul a crescut suficient de mare încât Postgres anula salvările ("statement timeout") — orice editare, oricât de mică, rescria tot documentul.

Acum: **furnizorii, coșurile, mapările de import și setările** rămân în rândul vechi (`app_state`, mic, se salvează mereu întreg, la fel ca înainte), dar **produsele, comenzile și listele de preț au fiecare propriul tabel**, cu un rând per entitate — o editare a unui singur produs scrie un singur rând, nu tot catalogul.

```sql
create table app_state (
  id text primary key default 'main',
  data jsonb not null default '{}'::jsonb,  -- {suppliers, carts, importMappings, settings}
  updated_at timestamptz not null default now()
);
alter table app_state enable row level security;
create policy "authenticated select" on app_state for select using (auth.role() = 'authenticated');
create policy "authenticated insert" on app_state for insert with check (auth.role() = 'authenticated');
create policy "authenticated update" on app_state for update using (auth.role() = 'authenticated');

create table products (
  key text primary key,   -- aceeași cheie folosită intern în aplicație (makeKey: barcode sau nume+cantitate)
  data jsonb not null,
  updated_at timestamptz not null default now()
);
alter table products enable row level security;
create policy "authenticated select" on products for select using (auth.role() = 'authenticated');
create policy "authenticated insert" on products for insert with check (auth.role() = 'authenticated');
create policy "authenticated update" on products for update using (auth.role() = 'authenticated');
create policy "authenticated delete" on products for delete using (auth.role() = 'authenticated');

create table orders (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);
alter table orders enable row level security;
create policy "authenticated select" on orders for select using (auth.role() = 'authenticated');
create policy "authenticated insert" on orders for insert with check (auth.role() = 'authenticated');
create policy "authenticated update" on orders for update using (auth.role() = 'authenticated');
create policy "authenticated delete" on orders for delete using (auth.role() = 'authenticated');

create table price_lists (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);
alter table price_lists enable row level security;
create policy "authenticated select" on price_lists for select using (auth.role() = 'authenticated');
create policy "authenticated insert" on price_lists for insert with check (auth.role() = 'authenticated');
create policy "authenticated update" on price_lists for update using (auth.role() = 'authenticated');
create policy "authenticated delete" on price_lists for delete using (auth.role() = 'authenticated');
```

Regula de securitate (RLS) e identică pe toate patru: **oricine e logat** poate citi/scrie. Nu există separare pe utilizator — toată lumea logată vede și editează aceleași date (intenționat, e un tool de echipă).

**Migrare automată, o singură dată:** la prima încărcare după ce aceste tabele au fost create, dacă `products`/`orders`/`price_lists` sînt goale dar rândul vechi `app_state` încă are date inline pentru ele, aplicația le mută singură (`fullResyncToTables()` în `index.html`) — idempotent, un al doilea rulaj nu strică nimic. Nu șterge rândul vechi, doar nu mai scrie în el cîmpurile grele de acum încolo.

**Salvare granulară:** fiecare mutație din aplicație marchează ce anume s-a schimbat (`touchProduct`/`touchOrder`/`touchPriceList` în `index.html`), iar la salvare (`doSaveNow`) se scrie DOAR ce e marcat, pe bucăți de ~300 rânduri per cerere (chiar și cînd mii de produse sînt marcate deodată, ca la o schimbare de curs valutar). Rândul `app_state` se salvează întreg de fiecare dată (e mic, nu-i o problemă).

**Resincronizare manuală:** din **Setări → Resincronizare completă cu baza de date**, un buton rescrie tabelele exact din ce e acum în memorie și șterge orice rând rămas fără corespondent local — util dacă ceva pare desincronizat (ex: un tab rămas mult timp offline).

### Schema (tabelul `app_state_history`)

Plasă de siguranță pentru „am șters ceva din greșeală": la fiecare salvare (dar nu mai des de o dată la 15 minute) aplicația păstrează o copie completă a datelor într-un rînd nou, aici. Din tab-ul **Setări → Istoric versiuni**, utilizatorul poate vedea lista de momente salvate și reveni la oricare dintre ele. Tabelul trebuie creat o singură dată, manual, în SQL Editor din Supabase:

```sql
create table app_state_history (
  id bigserial primary key,
  data jsonb not null,
  created_at timestamptz not null default now()
);
alter table app_state_history enable row level security;
create policy "authenticated select" on app_state_history for select using (auth.role() = 'authenticated');
create policy "authenticated insert" on app_state_history for insert with check (auth.role() = 'authenticated');
create policy "authenticated delete" on app_state_history for delete using (auth.role() = 'authenticated');
```

Aplicația păstrează automat doar ultimele 200 de instantanee (le șterge pe cele mai vechi după fiecare instantaneu nou), ca tabelul să nu crească nelimitat.

### Chei de conectare (în cod, în `index.html`)

```js
var SUPABASE_URL = 'https://wijumzjsgjrzzipgdeyd.supabase.co';
var SUPABASE_ANON_KEY = 'sb_publishable_HSpJConvyLeGt3zPf7h8bw_RniB4NC7';
```

Cheia `anon`/`publishable` **e menită să fie publică** — apare în codul sursă al paginii, vizibilă oricui. Securitatea reală vine din regulile RLS de mai sus (trebuie autentificat), nu din secretul cheii.

### Utilizatori (login în aplicație)

Se gestionează din Supabase → **Authentication → Users**:
- **Add user → Create new user**: tu setezi email+parolă direct.
- **Add user → Send invitation**: persoana primește un email, își setează singură parola (recomandat pentru colegi).

Aplicația are și:
- **„Am uitat parola"** pe ecranul de login → trimite email de resetare.
- **„Schimbă parola"** în tab-ul Setări → Cont, pentru cineva deja logat.

> Important: la prima configurare, câmpul **Site URL** din Supabase → Authentication → URL Configuration trebuie să fie link-ul live (`https://iurcik343-netizen.github.io/panou-achizitii/`), nu `localhost:3000` (valoarea implicită) — altfel linkurile din emailurile de invitație/resetare duc în gol.

## 6. Integrare MoySklad — cum funcționează

MoySklad **nu permite** apeluri directe din browser: nu trimite headere CORS, iar tokenul de acces nu poate fi expus în codul unei pagini publice (oricine l-ar putea citi și fura accesul la cont). De-asta există Worker-ul intermediar.

### Rutele Worker-ului (`moysklad-proxy/worker.js`)

Worker-ul răspunde diferit după parametrul din URL:

| Apel | Ce face | Folosit de |
|---|---|---|
| `GET /` (fără parametri) | Stoc rapid: combină `entity/product` (barcode-uri) cu `report/stock/all/current` (cantități) → `{ "barcode": cantitate }` | Butonul „Actualizează stocuri MoySklad" din tab-ul Comparație produse |
| `GET /?catalog=1` | Catalog complet: nume, barcode, preț de achiziție (`buyPrice`), stoc, zile în depozit (`stockDays`), link imagine miniaturală — din `entity/product` + `report/stock/all` (raportul extins) | Tab-ul „Produse MoySklad" |
| `GET /?siteproducts=1` | Lista paginilor de produs (RO) de pe sublime.md, din `sitemap-products.xml` + sitemap-urile pe categorii | „Linkuri site / feed ChatGPT" — pasul 1 |
| `POST ?action=siteScan` | Citește max. 40 de pagini de produs (doar `https://sublime.md/ro/produse/…`, una cîte una, oprire la primul 403/429 cu `blocked`) și întoarce din schema.org `Product`: sku (= codul MoySklad), poză, preț, disponibilitate | idem |
| `POST ?action=ensureSiteAttrs` / `setSiteLinks` | Creează o singură dată (idempotent) cîmpurile suplimentare de tip link „Link site" și „Poza site" pe produse; scrie linkul + poza pe max. 100 de produse într-o singură cerere MoySklad (actualizare în masă, doar aceste două cîmpuri), cu confirmare per produs din răspuns | „Linkuri site / feed ChatGPT" — pasul 2 |
| `GET /?feed=chatgpt` (`&download=1` fișier, `&refresh=1` regenerare acum — max. o dată la 5 min, `&status=1` starea ultimei generări) | Feed CSV pentru ChatGPT, generat din **feedul Google (XML) al site-ului ECOM** (secretul `ECOM_FEED_URL`) și ținut în KV (`FEED_KV`), regenerat la 6 ore de cron-ul `0 */6 * * *`. Public, fără MoySklad | ChatGPT („Folosește o adresă URL găzduită") și butonul „Descarcă CSV" |
| `GET /?history=<id-produs-moysklad>` | Istoric achiziții pentru UN produs: dată, furnizor, cantitate, preț plătit — din `entity/supply` filtrat cu `filter=assortment=<link produs>` (nu scanează tot istoricul contului) | Săgeata de expandare (▸) din tab-ul „Produse MoySklad", încărcat la cerere |

> Bug găsit și reparat: rândurile din `report/stock/all` vin cu un `meta.href` care are un query string atașat (`...?expand=supplier`) — dacă îl compari direct cu ID-ul curat din `entity/product`, nu se potrivesc niciodată și stocul/zilele în depozit rămân goale. Rezolvarea: se taie orice ce vine după `?` înainte de comparație (funcția `extractId` din worker.js).

> Imaginile **nu** trec prin Worker — `report/stock/all` include deja link-ul `image.tiny.href`, iar acesta s-a dovedit a fi public, fără autentificare (testat direct, răspunde 200 OK). Aplicația pune acest link direct în `<img src>`, fără niciun ocol.

### Variabile configurate pe Worker (Cloudflare → Settings → Variables and secrets)

| Nume | Tip | Valoare |
|---|---|---|
| `MOYSKLAD_AUTH` | **Secret** | `Bearer <access_token>` — tokenul MoySklad (vezi mai jos cum se generează) |
| `ECOM_FEED_URL` | **Secret** | Adresa feedului Google (XML) al site-ului ECOM, cu tokenul inclus — sursa feedului ChatGPT |
| `FEED_KV` | **Binding KV** | Namespace KV în care se ține feedul ChatGPT pregătit |
| `ALLOWED_ORIGIN` | Text | `*` (oricine poate apela Worker-ul; datele expuse sunt doar cantități, fără informații sensibile) |

> **După orice modificare de variabile**, Cloudflare creează o versiune nouă dar **nu o pune automat live**. Trebuie mers la tab-ul **Deployments** → găsit ultima versiune → meniul „..." → **Promote version** → confirmat la 100% trafic. Fără acest pas, Worker-ul continuă să ruleze cu variabilele vechi.

### Cum se generează/regenerează tokenul MoySklad

Tokenul se obține trimițând login+parolă (o singură dată) către MoySklad, care întoarce un token de acces reutilizabil. Se rulează local, în PowerShell (**niciodată** distribuit prin chat/email):

```powershell
$cred = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("login:parola"))
curl.exe --compressed -X POST "https://api.moysklad.ru/api/remap/1.2/security/token" -u "login:parola"
```

Răspuns așteptat: `{"access_token":"...."}`. Copiezi acea valoare, o pui pe Cloudflare ca `Bearer <valoare>`, la `MOYSKLAD_AUTH`.

> Generarea unui token nou **invalidează automat** tokenul anterior — nu există limită la câte poți genera, e gratuit și instant.

### Cum se folosește în aplicație

- Tab **Setări → MoySklad — stocuri**: se completează URL-ul Worker-ului (`https://moysklad-proxy.iurcik343.workers.dev`), se apasă **Testează și salvează**.
- Tab **Comparație produse**: apare un buton **„🔄 Actualizează stocuri MoySklad"** — sincronizarea e **manuală**, nu automată. Fiecare click ia cantitățile curente din MoySklad și le afișează în coloana **„Stoc MS"**, pentru orice produs al cărui barcode se potrivește.
- Tab **„Produse MoySklad"** (catalog separat, complet independent de fluxul de comparare furnizori) — vezi secțiunea 7 de mai jos.
- Datele MoySklad (stoc, catalog, istoric) **nu se salvează** în Supabase — sunt doar în browser. Istoricul de achiziții se ține și în `localStorage` (cheia `pt_history_cache_v1`), dar are dată de aducere (`fetchedAt`) și se **reîmprospătează automat în fundal după 6 ore** (5 minute pentru un produs deschis explicit) (vezi mai jos, secțiunea 7); stocul și catalogul cer apăsarea manuală a „Actualizează"/„Sincronizează".

## 7. Tab-ul „Produse MoySklad" — catalogul complet

Un tab separat, gândit ca listă de referință a **întregului** catalog MoySklad — independent de tab-ul „Comparație produse" (care ține doar produsele urmărite manual, per furnizor).

- **Buton „🔄 Sincronizează catalogul MoySklad"** — aduce toate produsele active (nearhivate), cu: imagine miniaturală, barcode, denumire, preț de achiziție anterior (`buyPrice`, convertit din bani în unități întregi + moneda reală), stoc curent, zile în depozit (`stockDays` — cu cât e mai mare, cu atât produsul stă mai mult nevândut).
- **Căutare** după nume sau barcode, cu o limită de afișare la 200 de rânduri (catalogul poate avea mii de produse) — se îngustează prin căutare.
- **Săgeata (▸) de lângă fiecare produs** — expandează un panou cu **istoricul de achiziții**: dată, furnizor, cantitate, preț plătit. Se încarcă **la cerere** (doar când expandezi acel produs), nu în masă la sincronizare, ca să nu încetinească totul — fiecare produs cu istoric propriu înseamnă un apel separat către MoySklad.
- Ultimele 20 de recepții per produs (limită fixă în cod, `limit=20` în worker.js, la ruta `?history=`).
- **Istoricul din cache nu mai rămîne vechi la nesfîrșit.** Înainte, odată adus pentru un produs, istoricul rămînea în `localStorage` pe nedefinit și o recepție nouă din MoySklad (ex: o приемка din septembrie) nu apărea NICIODATĂ în aplicație, deși Worker-ul o returna corect. Acum fiecare intrare are `fetchedAt` și, după 6 ore (`HISTORY_MAX_AGE_MS` în `index.html`; 5 minute, `HISTORY_EXPANDED_MAX_AGE_MS`, pentru un produs deschis explicit cu ▸), se reîmprospătează în fundal la următoarea afișare a produsului — istoricul vechi rămîne vizibil pînă sosește cel nou, și rămîne și dacă reîmprospătarea eșuează (reîncercare după 10 minute). Intrările vechi, fără `fetchedAt`, se reîmprospătează o dată. Un răspuns 429 de la MoySklad oprește 20 de secunde toată coada de istoric (maxim 3 reluări per produs).

### Editorul de prețuri (integrat în lista de produse a unui brand)

În lista unui brand, fiecare rând are poza, stocul și, direct editabile, **Preț de vânzare** și **Magazin și Online** (+ %); deschizînd produsul (▸) apar restul prețurilor. Prețurile se citesc din MoySklad doar cînd rîndul apare pe ecran (primele 12 imediat, restul la scroll). Acoperă **toate tipurile de preț** ale produselor din MoySklad, editabile cu procente (aceeași tehnologie ca în Comenzi): Achiziție $ („Pret furnizor in $"), Sinecost MDL („Закупочная цена"), Preț de vânzare („Pret de Vinzare"), Preventiv (reduceri) (în Comenzi: „Secundar"), Beauty Expo, **Magazin și Online** (prețul cu reducere online/magazine), Pachet I/II/III. Citite cu `GET /?attrs=<id>`, scrise cu `POST ?action=setAttrs` (neschimbat).

- Preț ↔ % de reducere față de Prețul de vânzare; la schimbarea Prețului de vânzare, toate prețurile derivate își păstrează procentul.
- Se trimit **doar câmpurile modificate**, după o fereastră de revizuire cu lista modificărilor și avertismente (sub sinecost, peste prețul de vânzare, variație >50%).
- Dacă se schimbă Prețul de vânzare sau Magazin și Online → mesaj standard pentru magazin (editabil, cu buton de copiere), ex: „Preț de vânzare modificat în: 325 / Preț cu reducere: 289".
- Jurnal de audit în `state.settings.priceChangeLog` (ultimele 300 de modificări: cine, ce, când, era → acum) — fără schimbări de schemă.
- `worker.js` validează acum pe server valorile din `setAttrs` (număr finit între 0 și 10.000.000) — **necesită redeploy manual** al Worker-ului în Cloudflare.

### Linkuri site și feed pentru ChatGPT (butonul „🔗 Linkuri site / feed ChatGPT")

Scop: un feed de produse pe care ChatGPT îl citește singur, periodic (opțiunea „Folosește o adresă URL găzduită"), cu link către pagina produsului de pe sublime.md. Linkul paginii nu există în MoySklad, deci panoul îl află din site:

1. **Citește site-ul** — Worker-ul ia sitemap-ul (~3.900 de pagini RO) și citește paginile în loturi de 20, **strict una cîte una** (pauză 0,4 s), un singur lot odată — prima citire durează ~45 de minute. Motiv: site-ul e pe Hostinger, al cărui CDN (`hcdn`) răspunde 429 la cereri simultane și apoi blochează temporar (403) adresa Worker-ului (incident real la prima rulare, cu 8 cereri simultane). La primul 403/429 Worker-ul se oprește și întoarce `blocked`; panoul face pauze de 1, 2, 5, 10, 15 minute și reia, iar dacă tot nu progresează se oprește cu mesaj („încearcă peste o oră"). Din blocul schema.org `Product` se ia `sku` — verificat: e **codul** produsului din MoySklad (comparat exact, ca text: „028058" ≠ „28058"). Rezultatul se ține în `localStorage` (`pt_site_scan_cache_v1`) 7 zile: o reîncărcare a paginii în mijlocul citirii continuă de unde a rămas; paginile eșuate se reiau la următoarea apăsare; „recitește tot de la zero" ignoră cache-ul.
2. **Potrivire și salvare** — grupe: deja salvate, noi, link schimbat (se înlocuiesc doar cu bifa explicită), cod inexistent în MoySklad / produs arhivat, pagini fără sku (ex: seturi cadou), cod dublu în MoySklad sau pe site (sărite, nu se ghicește), pagini necitite, produse cu stoc fără pagină pe site. „Scrie în MoySklad" cere confirmare, creează la nevoie cîmpurile „Link site" și „Poza site" (tip link) și scrie în loturi de 100, cu pauză între loturi și reîncercare la 429/5xx. Jurnal în `state.settings.siteLinkLog` (ultimele 50 de rulări: cînd, cîte, cîte erori, cîte înlocuite).
3. **Feed** — linkul `<URL Worker>?feed=chatgpt` (se pune în ChatGPT) și butonul „Descarcă CSV pentru ChatGPT". **Din 4.12.2026 sursa e feedul Google Merchant (XML) al site-ului ECOM**, nu MoySklad și nici cîmpurile „Link site"/„Poza site" (pașii 1–2 nu mai sînt necesari pentru feed). Fiecare `<item>` → un rînd CSV (UTF-8, cu antet): `item_id` ← `g:id`, `title` ← `g:title`, `description` ← `g:description` (text simplu, fără HTML, max. 5000 caractere), `url` ← `g:link`, `image_url` ← `g:image_link`, `additional_image_urls` ← toate `g:additional_image_link` separate prin virgulă, `brand` ← `g:brand`, `gtin` ← `g:gtin` (gol dacă lipsește; golit și dacă e cod intern EAN-13 cu prefix 20–29 sau are cifra de control greșită — ~88 de produse), `identifier_exists` (`false` dacă `gtin` e gol), `price` ← `g:price` („396.00 MDL"), `availability` (`in stock`→`in_stock`, `out of stock`→`out_of_stock`, `preorder`→`pre_order`, `backorder`), `condition` = `new`, `product_category` ← `g:product_type`, `seller_name` = `Sublime`, `seller_url` = `https://sublime.md`, `store_country` = `MD`, `target_countries` = `MD`. Se exclud rîndurile fără `g:link`, fără `g:image_link` sau cu preț 0. `g:sale_price` (prezent la ~565 de produse) **nu** e preluat deocamdată.
   - **Cache**: CSV-ul pregătit stă în KV (cheia `chatgpt_feed_csv`, cu data generării și numărul de produse), deci linkul răspunde imediat. Dacă cron-ul n-a rulat 12 ore, prima cerere servește feedul existent și pornește regenerarea în fundal. Un feed nou cu sub jumătate din produsele celui anterior (site în mentenanță, răspuns trunchiat) **nu** înlocuiește feedul bun; eroarea se vede în `?feed=chatgpt&status=1`. Fără KV legat, feedul se generează la fiecare cerere (~2 s).
   - **Deploy**: în Cloudflare → Workers → moysklad-proxy: (1) Storage → KV → namespace nou (ex. `chatgpt-feed`) și în Settings → Bindings → KV namespace cu numele variabilei **`FEED_KV`**; (2) Settings → Variables and secrets → secret **`ECOM_FEED_URL`** = adresa feedului Google al site-ului (conține token — nu se pune în cod); (3) Settings → Triggers → Cron Triggers → adaugă **`0 */6 * * *`** (cron-ul existent al reconcilierii rămîne; Worker-ul le deosebește după expresie); (4) după deploy, deschide o dată `?feed=chatgpt&refresh=1`.

Se salvează doar linkul **RO** — pagina RU are aceeași adresă cu `/ru/` în loc de `/ro/`. Linkul fără limbă (`/produse/…`) redirecționează mereu pe `/ro/`, indiferent de limba browserului (testat), deci nu aduce nimic în plus. **După trecerea site-ului pe ECOM** linkurile se schimbă: se rulează din nou pașii 1–2 (cu bifa de înlocuire); dacă site-ul nou nu mai publică `sku` în schema.org sau are alt sitemap, trebuie adaptate `handleSiteProducts` / `parseProductPage` din worker.js.

## 8. Design

Paleta actuală (variabile CSS, în `:root`, la începutul `index.html`):

```css
--bg: #F2F5F4;       /* fundal pagină */
--panel: #FFFFFF;    /* carduri/panouri */
--accent: #0F6E56;   /* teal — butoane, linkuri, accente */
--accent-dark: #085041;
--text: #1E2624;
--text-soft: #71827D;
```

Font: sans-serif ('Segoe UI' și fallback-uri) peste tot — nu se mai folosește serif (schimbare intenționată față de designul inițial, mai "editorial").

Există și un prim pas de responsive (media query pentru ecrane sub 640px) — util pentru acces de pe telefon, dar nu testat exhaustiv pe toate tab-urile.

## 9. Probleme întâlnite și rezolvate (istoric util)

- **Câmpul de parolă arăta rupt la login** — regula CSS pentru inputuri uita `input[type=password]`. Rezolvat prin includerea lui explicită în selector.
- **`git push` blocat constant** — restricție locală de siguranță în mediul de lucru folosit la dezvoltare; soluția a fost upload manual prin GitHub web UI. Nu are legătură cu GitHub sau cu proiectul în sine.
- **Invitațiile Supabase duceau la `localhost:3000`** — trebuia actualizat câmpul **Site URL** din Supabase Authentication → URL Configuration cu link-ul live.
- **Token MoySklad: eroare „415 Unsupported Media Type"** — o particularitate de compatibilitate; s-a rezolvat folosind `curl.exe -u login:parolă` (curl calculează el headerul de autentificare) în loc de a-l construi manual.
- **„Failed to fetch" la sincronizarea stocurilor, doar când deschis local** — Worker-ul avea `ALLOWED_ORIGIN` restricționat la domeniul GitHub Pages; deschiderea fișierului local (`file://`) trimite o origine diferită, blocată de CORS. Rezolvat prin setarea `ALLOWED_ORIGIN = *`.
- **Modificarea variabilelor pe Cloudflare nu avea efect imediat** — trebuie „promovată" manual noua versiune la 100% trafic din tab-ul Deployments (vezi secțiunea 6).
- **Branduri greșite apărute la import** — la importul din Excel, dacă numele fișierului conținea o virgulă (ex: „Nume produs [30ml], factura.xlsx"), codul presupunea greșit că partea dinaintea virgulei e brandul întregului fișier, și îl aplica la toate produsele fără brand real din acel fișier. Reparat prin eliminarea completă a acestei presupuneri (`extractBrandFromFilename`) — acum, fără o coloană de brand mapată explicit, produsul rămâne fără brand. Pentru brandurile deja corupte, există butonul **„🔧 curăță branduri greșite"** (tab Comparație produse) — șterge orice brand care conține caracterul `[`, semn sigur că era de fapt o denumire de produs.
- **În mentenanța MoySklad apărea tot codul HTML al paginii de mentenanță în toast** — MoySklad răspunde cu o pagină HTML („Технические работы", cod 503), iar Worker-ul o pune brută în `detail`. Helper nou `humanMsErrorInfo` în `index.html` îl transformă în mesaje clare (mentenanță, limită de rată 429/1061, conexiune picată, pagină de eroare generică), folosit la sincronizarea catalogului („Lucrezi în continuare cu ultimul catalog salvat"), testul conexiunii din Setări, trimiterea prețurilor și istoricul de achiziții. Erorile trecătoare de istoric se reiau automat după 10 minute. Toast-urile de eroare stau mai mult, proporțional cu lungimea mesajului.
- **„Trimite prețurile în MoySklad" era lent chiar dacă modificai un singur preț** — scria toate câmpurile tuturor produselor din comandă (o citire + o scriere în MoySklad per produs). Acum compară instant (fără cereri de rețea) cu instantaneul MoySklad din `msAttrsCache` și trimite doar produsele cu un preț de vînzare schimbat (Preț, Secundar, Pachet 1/2/3), doar câmpurile care diferă; diferențele doar la Sinecost/Achiziție nu declanșează trimiterea (`MS_PUSH_COST_TRIGGERS = false` în `index.html`). Confirmarea listează modificările.
- **„Trimite prețurile" părea blocat chiar și pentru un singur produs** — MoySklad limitează cererile simultane per cont (eroarea 1073 / 429), iar o cerere de istoric durează 7–12 s (măsurat pe Worker-ul live). La deschiderea unei comenzi mari, zeci de cereri de fundal (istoric, atribute, poze) ocupau tot bugetul, iar trimiterea stătea la coadă sau primea 429. Acum, cât timp rulează o operație a utilizatorului (trimitere/import prețuri, sincronizare catalog), încărcările de fundal nu pornesc cereri noi (se reiau singure), plafonul total de fundal e 4 cereri simultane (istoric: 3), iar catalogul se resincronizează automat înainte de trimitere/import doar dacă are peste 6 ore (era 1 oră).
- **Stocul și zilele în depozit ieșeau goale în catalogul MoySklad** — rândurile din raportul extins `report/stock/all` vin cu `meta.href` având un query string atașat (`?expand=supplier`), care nu se mai potrivea cu ID-ul curat din lista de produse. Reparat prin tăierea query string-ului înainte de comparație.

## 10. Limitări cunoscute, de reținut

- **Editare simultană**: dacă două persoane salvează în același minut, ultima salvare câștigă — nu există îmbinare automată a modificărilor. Pentru uz zilnic normal, riscul e mic, dar merită știut.
- **Datele MoySklad (stoc, catalog, istoric) nu se actualizează singure** — necesită apăsarea manuală a butoanelor de sincronizare, de fiecare sesiune de lucru.
- **Fără mediu de test separat** — testele de cod noi rulează pe **aceleași date reale** din Supabase ca și utilizarea zilnică. Schimbări riscante (ex: funcții de ștergere în masă) ar trebui testate cu grijă, ideal când nimeni altcineva nu lucrează activ.
- **Catalog foarte mare (multe mii de produse)**: Worker-ul MoySklad are un prag de siguranță la paginare (se oprește după ~200.000 de produse citite) — nerelevant pentru cataloage normale, dar de reținut dacă sincronizarea pare incompletă pe un catalog uriaș.
- **Istoricul de achiziții arată doar ultimele 20 de recepții** per produs (limită fixă, ajustabilă în `worker.js`, ruta `?history=`).

## 11. Ce faci dacă ceva nu merge

1. **Aplicația nu se încarcă deloc / pagină albă** → verifică în consola browserului (F12 → Console) dacă apare o eroare JS; de obicei indică o greșeală de sintaxă introdusă la o editare recentă a `index.html`.
2. **Nu te poți loga** → verifică email/parolă în Supabase → Authentication → Users; poți reseta parola din acolo, sau prin „Am uitat parola" din aplicație.
3. **Datele nu se salvează** → verifică în consolă erori de la Supabase (de obicei mesaj clar, afișat și ca notificare roșie în aplicație); poate fi un RLS greșit configurat sau proiectul Supabase în pauză (planurile gratuite pot pune proiectul „to sleep" după inactivitate lungă — se trezește automat la prima cerere, cu o mică întârziere).
4. **Stocurile/catalogul MoySklad nu se actualizează** → verifică mai întâi tab-ul Setări (butonul „Testează și salvează" arată eroarea exactă); dacă tokenul a expirat/fost schimbat, se regenerează (secțiunea 6) și se pune din nou pe Cloudflare, cu promovare de versiune.
5. **Imaginile din catalog nu apar** → normal pentru produsele fără imagine încărcată în MoySklad; pentru celelalte, verifică în consolă (F12) dacă link-ul `image.tiny.href` întors de MoySklad mai răspunde public (s-ar putea schimba politica lor de acces în timp).
6. **Ai nevoie de o versiune anterioară a codului** → tot istoricul e păstrat pe GitHub (`https://github.com/iurcik343-netizen/panou-achizitii/commits/main`), fiecare commit poate fi vizualizat sau restaurat.
