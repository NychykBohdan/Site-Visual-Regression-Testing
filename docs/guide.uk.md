# Візуальний/технічний regression-чек сайту

Знімає стан сторінок сайту (за замовчуванням desktop 1440×900, tablet 768×1024 (iPad Mini) і mobile 390×844)
і порівнює вибраний **референс** (еталонний стан) з вибраною **копією** (стан після змін).
Референсів і копій може бути скільки завгодно, кожен має назву та необов'язкову примітку.

## Налаштування
- `pages.json` — список сторінок: `slug`, `name`, `url`, опційно `dynamic` (стрічка/контент оновлюється),
  `infinite` (infinite-scroll), `expectStatus` (напр. 404), `lang` (мова сторінки, див. «Мультимовні сайти»).
- `config.json` — параметри сайту (усе, чого немає у файлі, береться з дефолтів у `src/config.mjs`):

| Ключ | Призначення |
|---|---|
| `siteName` | назва в заголовку звіту |
| `firstPartyHosts` | «свої» домени (з піддоменами). Помилки з них — FAIL/WARN, зі сторонніх — INFO |
| `hostAliases` | хости, які вважаються однаковими при порівнянні (`test.example.com` → `example.com`) |
| `locale`, `timezoneId`, `viewports` | налаштування браузера; `device` — ім'я пристрою Playwright. Назва viewport (`desktop`, `tablet`, `mobile`) — це назва теки в знімку. `viewports` задається цілком: якщо ключ є в конфігу, дефолтні viewport не додаються |
| `ads.slotSelector` | CSS-селектор рекламних слотів |
| `ads.slotIdPattern` | regex для id слота; 1-ша група — стабільний ключ (зона), якщо в id є змінний hash |
| `ads.hostPattern` | regex доменів рекламних мереж (статистика запитів) |
| `ads.criticalHostPattern` | якщо запити до цих доменів зникли — FAIL |
| `modal.selector` | модальний/липкий банер (`null` — не відстежувати); `openClass`, `closeSelector`, `stickyAttr`, `waitMs` |
| `pixels.headerStrip`, `pixels.footerStrip` | висота смуг шапки/футера (px) для «template»-порівняння; `headerStrip` задається окремо для кожного viewport |
| `languages.default` | мова сторінок без `lang` і без мовного префікса в URL (напр. `"uk"`) |
| `languages.codes` | мовні префікси/піддомени для визначення мови з URL (напр. `["en", "ru"]`), на додачу до мов із поля `lang` |
| `languages.fromUrl` | визначати мову з префікса шляху (`/en/...`) або піддомену (`en.example.com`), за замовчуванням `true` |
| `sites` | для `compare-sites`: список `names`, шаблони хостів `sourceHost`/`targetHost` з `{site}` (можна з портом), `authOn`, `scheme` (`https` за замовчуванням) |

Інший файл конфігу/сторінок можна передати через `--config <file>` / `--pages <file>`.
Кожна команда показує свої опції через `--help`; невідома опція або опція без значення — помилка з підказкою (код виходу 2).

### Мультимовні сайти
Якщо в списку сторінок **дві і більше мови**, знімок розкладається спершу по теках мов, а вже в них — скріни, json і html
(див. «Де зберігаються знімки»). Якщо мова одна, структура звичайна, без тек мов.

Мова сторінки визначається **до зйомки**, зі списку сторінок, а не з вмісту сторінки, тож референс і копія завжди мають однакову структуру:
1. поле `lang` у `pages.json`;
2. мовний префікс шляху (`/en/about/`) або піддомен (`en.example.com`), якщо це одна з відомих мов
   (мови з поля `lang` інших сторінок + `languages.codes`);
3. `languages.default`;
4. інакше сторінка потрапляє в теку `common`.

`discover` визначає мови сам і пише `lang` у кожну сторінку (лише якщо мов 2+):
- з `hreflang` у sitemap (`<xhtml:link rel="alternate" hreflang="en" href="..."/>`);
- для сторінок без hreflang — з мовного префікса URL. Відповідність префікса мові береться з тих самих hreflang,
  тому `/ua/...` з `hreflang="uk"` дасть мову `uk`;
- мова сторінок без префікса — мова головної за hreflang (або `--default-lang uk`);
- якщо hreflang у sitemap немає: `--langs en,ru --default-lang uk`; `--no-lang` — не визначати мови.

Slug унікальний у межах мови, а мовний префікс зі slug прибирається: `/en/about/` → `en/about`, `/about/` → `uk/about`.
Тому однакові сторінки різних мов мають однакові імена файлів у своїх теках.
Фільтри: `--lang uk,en` (capture і compare), а `--only`/`--redo` приймають `home` (усі мови) або `en/home` (одна мова).
Структура визначається повним списком сторінок (до `--only`/`--lang`), тому референс і копію треба знімати з тим самим `pages.json`.

### Автоматичний список сторінок з robots.txt
`pages.json` можна не заповнювати вручну. Команда `discover` читає `robots.txt`, бере директиви `Sitemap:`, рекурсивно обходить
sitemap-файли (індекси, `.xml.gz`, текстові) і записує список сторінок:
```powershell
node src/discover.mjs https://example.com --dry-run                 # лише показати, що знайдено
node src/discover.mjs https://example.com --per-type 5 --add-404     # по 5 сторінок кожного типу + сторінка 404
node src/discover.mjs https://example.com --merge                    # дописати нові сторінки до наявного pages.json
node src/discover.mjs https://example.com --out pages-full.json      # повний список в окремий файл
node src/capture.mjs --ref full --pages pages-full.json
```
- Сторінки, заборонені правилами `Disallow` для `User-agent: *`, відкидаються (`--ignore-disallow` — не відкидати,
  `--agent Googlebot` — брати правила іншого агента). Враховуються `Allow`, `*` і `$`, як у Google.
- URL з інших доменів відкидаються (`www.` не враховується), `--any-host` — залишити.
- `--include <regex>` / `--exclude <regex>` — фільтр по шляху (напр. `--exclude "^/tag/"`), `--max N` — загальний ліміт.
- `--per-type N` бере по N сторінок з кожного типу sitemap (`post-sitemap1..N` → тип `post-sitemap`). Це зручно для великих
  сайтів: шаблони (стаття, рубрика, тег, сторінка) перевіряються, а зйомка не триває годинами.
- Якщо в `robots.txt` немає `Sitemap:`, пробуються `/sitemap_index.xml`, `/sitemap.xml`, `/wp-sitemap.xml`.
- Наявний файл без `--merge` або `--force` не перезаписується. При `--merge` наявні записи (з їхніми `dynamic`/`infinite`) не змінюються.
- Slug формується зі шляху (`/news/some-post/` → `news-some-post`), головна — `home` з `dynamic: true`.
  Поле `group` — тип sitemap, з якого взято сторінку (лише для довідки).
- Мультимовний сайт визначається автоматично (див. «Мультимовні сайти»): `--langs`, `--default-lang`, `--no-lang`.
  Піддомени сайту (`en.example.com`) вважаються своїм сайтом.
- Basic auth: `--auth user:pass` або змінна `CAPTURE_AUTH`.

## Де зберігаються знімки
```
references/<назва>/          референси
copies/<назва>/              копії
  index.json                 підсумок: назва, примітка, дата, домен(и), viewports, список сторінок
  screenshots/
    desktop/  home.png  home.fold.png  home.modal.png  home.infinite-1.png ...
    tablet/   ...
    mobile/   ...
  json/
    desktop/  home.json ...
    tablet/   ...
    mobile/   ...
  html/
    desktop/  home.html ...
    tablet/   ...
    mobile/   ...
reports/<референс>__vs__<копія>/   звіт порівняння (report.html, report.md, report.json, diff/[<мова>/]<viewport>/*.png)
```
Мультимовний сайт — спершу тека мови:
```
references/<назва>/
  index.json                 + multilang: true, langs: [uk, en, ...]
  uk/
    screenshots/desktop|tablet|mobile/  home.png ...
    json/desktop|tablet|mobile/         home.json ...
    html/desktop|tablet|mobile/         home.html ...
  en/
    screenshots/ ...  json/ ...  html/ ...
  common/                    сторінки без визначеної мови (якщо є)
```

## Що фіксується (на кожну сторінку × viewport)

| Файл | Зміст |
|---|---|
| `screenshots/<vp>/<slug>.png` | full-page скриншот (після прокрутки для lazy-load, модальний банер закрито) |
| `screenshots/<vp>/<slug>.fold.png` | перший екран «як бачить новий відвідувач» |
| `screenshots/<vp>/<slug>.modal.png` | момент, коли відкрився модальний/липкий банер (якщо налаштовано і він є) |
| `screenshots/<vp>/<slug>.infinite-N.png` | кроки infinite-scroll (лише сторінки з `infinite: true`) |
| `html/<vp>/<slug>.html` | відрендерений DOM |
| `json/<vp>/<slug>.json` | метадані, console/pageerror, мережеві помилки, HTTP-статус, DOM-«скелет», layout, ресурси CSS/JS, рекламні слоти (розмір, позиція, заповненість, креатив), модальний банер, CLS/LCP |

## Команди
### Швидко: перевірка після деплою
```powershell
node src/capture.mjs --ref before-deploy         # один раз, до змін: еталон
node src/check.mjs                               # після деплою: копія + порівняння з найновішим референсом + звіт у браузері
```
`check` знімає копію **тих самих сторінок і viewport, що в референсі** (URL, назви й очікуваний статус беруться зі знімка
референсу, тож копія збігається з ним, навіть якщо `pages.json` відтоді змінився), порівнює її з референсом і відкриває
`report.html`. Копія зберігається як `copies/check_<дата_час>`, звіт — `reports/<референс>__vs__<копія>/`.
```powershell
node src/check.mjs --since-ref before-plugins                # порівняти з конкретним референсом (назва, latest або шлях до теки)
node src/check.mjs --base https://test.example.com           # перевірити staging проти референсу продакшену
node src/check.mjs --only home,about --viewports desktop     # частина сторінок / viewport референсу
node src/check.mjs --name after-plugins --note "після оновлення плагінів"
```
Інші опції: `--lang`, `--auth`, `--workers`, `--pause`, `--headed` (як у capture), `--no-pixels`, `--compare-workers N`
(як `--no-pixels` / `--workers` у compare), `--no-open`, `--copy-out <тека>`, `--report-out <тека>`; усі — `--help`.
Звіт не відкривається без терміналу і коли задано змінну `CI`. Код виходу: 0 — без FAIL, 1 — є FAIL, 2 — помилка
(немає референсу, збій зйомки), тож `check` можна ставити кроком у CI після деплою.
Перевірки накопичуються в `copies/` — прибирати їх: `node src/prune.mjs --copy --keep 10`.

### Покроково
```powershell
npm install                                      # один раз
npx playwright install chromium                  # якщо браузер ще не встановлено

# 1. Зняти референс (еталон). Назва необов'язкова — без неї буде дата_час:
node src/capture.mjs --ref before-plugins --note "до оновлення плагінів"

# 2. Зняти копію (стан після змін); копій може бути кілька:
node src/capture.mjs --copy after-plugins --note "після оновлення плагінів"
node src/capture.mjs --copy staging --base https://test.example.com

# 3. Подивитись, що збережено (і скільки місця займає):
node src/list.mjs                                         # --ref | --copy | --reports, --no-size — швидше, без підрахунку місця

# 4. Порівняти вибраний референс з вибраною копією:
node src/compare.mjs --ref before-plugins --copy after-plugins
node src/compare.mjs --ref latest --copy staging          # latest = найновіший
node src/compare.mjs                                      # інтерактивний вибір зі списку
#   -> reports/before-plugins__vs__after-plugins/report.html  (відкрити в браузері)
```
Те саме через npm: `npm run ref -- <назва>`, `npm run copy -- <назва>`, `npm run list`, `npm run compare -- --ref a --copy b`, `npm run check`,
`npm run rm -- --ref a`, `npm run prune -- --keep 5 --dry-run`, `npm test`.

Опції capture:
- `--note "текст"` — примітка, видна в списку і звіті;
- `--only home,404` (або `en/home` для однієї мови) · `--lang uk,en` · `--viewports desktop,tablet` · `--headed`;
- `--workers 4` — скільки сторінок знімати паралельно (окремі вкладки), `--pause 500` — пауза між знімками в кожному потоці
  (дефолти — `capture.workers` / `capture.pauseMs` у конфігу). Пауза на рендер реклами (2,5 с) робиться лише на сторінках, де є рекламні слоти;
- `--scroll-step 0.7` · `--scroll-delay 300` — крок (частка висоти екрана) і пауза повільного прокруту перед знімком (дефолти — `scroll.step` / `scroll.delayMs` у конфігу);
- `--base https://test.example.com` — підмінити origin усіх URL; `--auth user:pass` (або змінна `CAPTURE_AUTH`);
- якщо знімок з такою назвою вже є, capture зупиниться. Далі на вибір: `--skip-existing` — дознімати відсутні сторінки,
  `--redo a,b` — перезняти окремі сторінки, `--force` — перезняти все з нуля;
- `--out <тека>` — зберегти в довільну теку замість `references/`/`copies/`.

Опції compare: `--out <dir>` · `--only a,b` · `--lang uk,en` · `--viewports desktop,mobile` · `--no-pixels` ·
`--workers N` — скільки потоків рахують піксельне порівняння (за замовчуванням до 4, залежно від кількості ядер; `0` — в основному потоці).
Замість назв можна передати шляхи до тек знімків: `node src/compare.mjs <тека-референсу> <тека-копії>`.
Порівнюються лише пари «сторінка × viewport», які є в обох знімках; решта перелічується у звіті як «не порівнювались».
Прапорці `dynamic`/`infinite` беруться з поточного `pages.json`, а якщо сторінки там уже немає, то зі знімка.
Кількість паралельних вкладок під час зйомки задає `--workers` (між знімками в кожному потоці — пауза `--pause`).
Код виходу `compare` = 1, якщо є хоч один FAIL.

### Прибирання знімків і звітів
```powershell
node src/rm.mjs --ref before-plugins --copy after-plugins --with-reports   # видалити знімки і звіти, зроблені з них
node src/rm.mjs --report before-plugins__vs__after-plugins                  # видалити звіт
node src/prune.mjs --keep 5 --dry-run                     # що буде видалено: усе, крім 5 найновіших референсів і 5 копій
node src/prune.mjs --older-than 30d --copy                # копії старші за 30 днів (найновіша лишається завжди)
node src/prune.mjs --incomplete                           # незавершені знімки (без index.json)
node src/prune.mjs --orphan-reports                       # звіти, знімків-джерел яких уже немає
```
Перед видаленням показується список і розмір, потім питається підтвердження; поза терміналом (CI, скрипти) потрібна опція `--yes`.
Видаляються лише теки всередині `references/`, `copies/` і `reports/`. Незавершені знімки `prune` не чіпає без `--incomplete`
(зйомка може ще тривати) і не рахує в `--keep`.

### Порівняння контенту кількох сайтів/піддоменів
```powershell
$env:CAPTURE_AUTH = "user:pass"     # якщо ціль за Basic auth (або --auth user:pass)
node src/compare-sites.mjs --only a,b --max 300
#   -> reports/sites-content/report.html, report.md, report.json
```
Для кожного імені з `config.sites.names` збирає URL із sitemap джерела (так само, як `discover`: `Sitemap:` з robots.txt,
індекси, `.xml.gz`; без них — стандартні адреси) і з внутрішніх посилань головної (для сайтів без sitemap — BFS),
завантажує ту саму сторінку з джерела і цілі та порівнює статус, редиректи, title, description, h1, текст і зображення.
HTML-звіт має фільтри за сайтом і наявністю відмінностей та пошук.

### Тести
```powershell
npm test              # модульні + наскрізний тест (~20 с, потрібен Chromium)
npm run test:unit     # лише модульні
```
Наскрізний тест (`test/e2e.test.mjs`) піднімає локальний сайт з відомими змінами (`test/fixtures/site.mjs`: «до» на `localhost`,
«після» на `127.0.0.1`) і проганяє discover → capture → compare → compare-sites → check, а також перевіряє HTML-звіт у браузері.
Нове правило порівняння варто покривати зміною у фікстурі й перевіркою в цьому тесті.

## Як читати звіт
- **FAIL** — майже напевно регресія: змінився HTTP-статус, нова помилка JS / власний ресурс 4xx / console.error сайту,
  зник рекламний слот або змінився його розмір, зник модальний банер, з'явився горизонтальний overflow, биті картинки, зник header/footer/main, шрифт не завантажився.
- **WARN** — варто глянути: змінилась структура DOM, meta/canonical/og, шрифти, висота сторінки, no-fill слота, зсув елементів,
  погіршилась продуктивність (`perf`): CLS зріс більше ніж на 0.1, LCP повільніший на 1 с і в 1.5 раза, TTFB повільніший на 0.5 с і вдвічі.
  Це один замір на знімок, тому пороги навмисно великі, а рівень — лише WARN.
- **INFO** — до відома (динамічний контент змінився, змінились версії/набір CSS/JS, помилки сторонніх доменів).

У `report.html`:
- фільтри за статусом, viewport і мовою, пошук по назві, URL і тексту проблем, «сховати INFO»;
- у кожному рядку — значення LCP/TTFB/CLS референсу й копії та переглядач знімків: **перший екран / уся сторінка** ×
  **поруч** (референс, копія, diff), **шторка** (повзунок: ліворуч від лінії — референс, праворуч — копія),
  **накладання** (повзунок — прозорість референсу) і **diff**. Зображення завантажуються, лише коли рядок розгорнуто.

Особливості:
- Рекламні креативи ротуються, тому піксельний diff **маскує рекламні слоти** (рожеві прямокутники в diff),
  а реклама порівнюється за наявністю/розміром/позицією/заповненістю.
- Для сторінок з `dynamic: true` піксельний diff першого екрана та всієї сторінки — лише INFO.
  Надійно порівнюються шапка та футер (окремі «template»-смуги), структура DOM і реклама.
- Перед full-page знімком сторінка **повільно прокручується** донизу (крок `scroll.step` × висота екрана, пауза `scroll.delayMs`),
  і на кожному кроці скрипт чекає до `scroll.imageWaitMs`, поки догрузяться видимі зображення. Потім решта `loading="lazy"`
  (слайди каруселей поза екраном тощо) перемикається на eager (`scroll.eagerImages`), і скрипт чекає всі зображення
  (до `scroll.finalWaitMs`). Зображення, що так і не догрузились, записуються в `imagesPending` у JSON сторінки,
  у лог (`img.pending=N`) і в `summary.imagesPending` в index.json.
- На сторінках з `infinite: true` full-page знімок робиться **без прокрутки** (будь-яка прокрутка тригерить підвантаження),
  а підвантаження фіксується кроками `infinite-1..5.png`.
- Порівнюється `titleInitial` (до прокрутки), бо деякі сторінки змінюють `document.title` динамічно.
- Перед реальним використанням варто зняти референс і копію без змін на сайті й порівняти їх:
  так видно «шум», який дає сам сайт.
