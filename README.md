# PlikMost

PlikMost to prosta aplikacja webowa (PWA) do przesyłania plików między telefonem a tabletem, albo dowolnymi dwoma urządzeniami z przeglądarką.

- Pliki idą **bezpośrednio** z urządzenia na urządzenie (WebRTC DataChannel, szyfrowanie DTLS). Nie przechodzą przez żaden serwer.
- Parowanie odbywa się **kodem QR**, bez serwera sygnalizacyjnego. Zapasowo działa kopiuj/wklej.
- Przed transferem oba urządzenia pokazują **6-cyfrowy kod weryfikacyjny**, który porównujesz wzrokiem (ochrona przed MITM).
- Po zakończeniu sprawdzana jest **integralność pliku** (SHA-256).
- To czysty HTML, CSS i JS: bez frameworków, bez build stepu, bez CDN i bez telemetrii.

## Pliki

```
index.html             strona (CSP w meta tagu)
app.js                 cała logika
style.css              wygląd (tryb ciemny)
sw.js                  service worker – praca offline
manifest.webmanifest   dane do „Dodaj do ekranu głównego”
icon*.png, icon.svg    ikony
qrcode.js              generator QR (Kazuhiko Arase, MIT)
jsQR.js                czytnik QR (cozmo/jsQR, Apache-2.0, licencja w jsQR.LICENSE)
tests/e2e.js           test automatyczny (Playwright) – niepotrzebny na serwerze

Wszystkie pliki aplikacji leżą w jednym folderze (bez podfolderów), żeby dało się je wgrać na GitHuba z telefonu.
```

## 1. Publikacja na GitHub Pages

Aplikacja **musi** działać przez HTTPS, bo przeglądarki udostępniają aparat i Web Crypto tylko na bezpiecznych stronach. GitHub Pages daje HTTPS za darmo.

1. Załóż konto na https://github.com (jeśli nie masz).
2. Kliknij **New repository**, nadaj nazwę (np. `plikmost`) i ustaw je jako **Public**. GitHub Pages w darmowym planie wymaga publicznego repozytorium. Pliki aplikacji nie zawierają żadnych sekretów, więc to bezpieczne.
3. W nowym repozytorium kliknij **Add file → Upload files** i wybierz wszystkie pliki z folderu `plikmost` oprócz folderu `tests` (z telefonu: **choose your files** i zaznacz wszystkie). Kliknij **Commit changes**.
   - Albo z terminala:
     ```bash
     cd plikmost
     git init && git add . && git commit -m "PlikMost"
     git branch -M main
     git remote add origin https://github.com/TWOJ_LOGIN/plikmost.git
     git push -u origin main
     ```
4. Wejdź w **Settings → Pages**. W sekcji *Build and deployment* wybierz **Source: Deploy from a branch**, gałąź **main**, folder **/ (root)** i kliknij **Save**.
5. Po 1–2 minutach strona będzie dostępna pod adresem `https://TWOJ_LOGIN.github.io/plikmost/`.

**Aktualizacja:** po każdej zmianie plików zwiększ numer w `sw.js` (`const CACHE = 'plikmost-v3'` itd.). Inaczej urządzenia mogą dalej używać starej wersji z pamięci podręcznej.

## 2. Dodanie do ekranu głównego

Otwórz adres strony na **obu** urządzeniach.

**Android (Chrome):**
1. Otwórz stronę w Chrome.
2. Menu **⋮** → **Dodaj do ekranu głównego** (albo **Zainstaluj aplikację**).
3. Potwierdź. Ikona PlikMost pojawi się na ekranie głównym, a aplikacja otworzy się bez paska adresu.

**iPhone / iPad (Safari):**
1. Otwórz stronę w **Safari** (inne przeglądarki na iOS mogą nie mieć tej opcji).
2. Przycisk **Udostępnij** (kwadrat ze strzałką) → **Do ekranu początkowego** → **Dodaj**.

**Tablet z Androidem:** tak samo jak telefon.

Po pierwszym otwarciu aplikacja działa też bez internetu, ale oba urządzenia nadal muszą być w tej samej sieci Wi-Fi.

## 3. Parowanie krok po kroku

1. Połącz oba urządzenia z **tą samą siecią Wi-Fi**.
   - Tip: jeśli nie masz Wi-Fi albo sieć blokuje połączenia między urządzeniami (sieci gościnne, hotele), włącz na telefonie **hotspot** i podłącz do niego tablet. To działa świetnie.
2. Na **pierwszym** urządzeniu (np. tablecie) otwórz PlikMost i naciśnij **Rozpocznij parowanie**. Pojawi się kod QR.
3. Na **drugim** urządzeniu (np. telefonie) naciśnij **Dołącz – zeskanuj kod**, zezwól na aparat i zeskanuj kod z pierwszego urządzenia. Telefon pokaże **swój** kod QR.
4. Na pierwszym urządzeniu naciśnij **Zeskanuj odpowiedź** i zeskanuj kod z telefonu.
5. Na obu ekranach pojawi się 6-cyfrowy kod, np. `482 913`. **Sprawdź, czy jest identyczny** i na obu urządzeniach naciśnij **Kody są identyczne**. Jeśli kody się różnią, naciśnij **Kody się różnią**: połączenie zostanie zerwane.
6. Gotowe. Możesz wysyłać pliki w obie strony.

Jeśli aparat nie działa, rozwiń **„Nie da się zeskanować? Skopiuj tekst”**, skopiuj tekst i wklej go na drugim urządzeniu w polu **„Wklej … jako tekst”**. Tekst możesz przesłać dowolną drogą (np. komunikatorem), bo kod weryfikacyjny z kroku 5 i tak wykryje podmianę.

## 4. Wysyłanie plików

- Naciśnij **Wybierz pliki do wysłania** (można zaznaczyć wiele). Na tablecie lub komputerze możesz też **przeciągnąć pliki** na stronę.
- Odbiorca zobaczy nazwę i rozmiar każdego pliku i musi nacisnąć **Akceptuj** (albo **Odrzuć**). Gdy oczekuje kilka plików, pojawia się **Akceptuj wszystkie oczekujące**.
- Widoczny jest pasek postępu i prędkość. Obie strony mogą w każdej chwili **anulować**.
- Po odebraniu suma SHA-256 jest porównywana z sumą nadawcy, a plik pobiera się automatycznie do folderu „Pobrane”. Jeśli przeglądarka zablokuje automatyczne pobieranie (np. iOS), naciśnij **Zapisz plik**.
- **Podczas przesyłania trzymaj aplikację otwartą na ekranie na obu urządzeniach.** Aplikacja próbuje blokować wygaszanie ekranu.

## 5. Bezpieczeństwo – jak to działa

| Zabezpieczenie | Realizacja |
|---|---|
| Szyfrowanie | WebRTC DTLS 1.2+ (wbudowane w przeglądarkę), nowy certyfikat ECDSA P-256 dla każdej sesji |
| Brak serwera | Oferta i odpowiedź WebRTC są przekazywane kodem QR. Opcjonalny STUN (Google) widzi tylko adres IP, nie dane |
| Ochrona przed MITM | Kod 6-cyfrowy = SHA-256(odcisk DTLS urządzenia 1, odcisk DTLS urządzenia 2, losowe nonce obu stron). Nonce są wymieniane schematem *commit–reveal*, więc atakujący nie może „dobrać” certyfikatu pasującego do kodu (szansa na oszukanie: 1 do 1 000 000) |
| Brak transferu przed weryfikacją | Każda wiadomość z plikiem przed potwierdzeniem kodu na **obu** urządzeniach zrywa połączenie |
| Zgoda odbiorcy | Dane pliku płyną dopiero po naciśnięciu **Akceptuj** |
| Integralność | SHA-256 (Web Crypto) z listy skrótów SHA-256 kolejnych fragmentów po 64 KB, porównywany po zakończeniu. Uwaga: ta wartość **nie** jest równa wynikowi `sha256sum` całego pliku |
| Nazwy plików | Biała lista znaków (litery z diakrytykami, cyfry, spacja, `._-()[]+,=!@#&'~`), usunięte znaki sterujące i znaki odwracające kierunek tekstu (np. U+202E), brak `..` i kropek na początku, nazwy zarezerwowane w Windows są zmieniane, limit 120 znaków / 200 bajtów |
| Rozmiar | Odbiorca przerywa, jeśli nadawca przyśle więcej bajtów niż zapowiedział |
| CSP | `default-src 'none'`, skrypty tylko z tej samej domeny, brak `eval`, brak skryptów inline, Trusted Types |
| Jednorazowość | Kody QR są ważne 10 minut i tylko dla danej sesji: odpowiedź z innej sesji jest odrzucana. Zamknięcie karty kończy sesję, a klucze nie są nigdzie zapisywane |

## 6. Test lokalny (dla programisty)

```bash
cd plikmost
python3 -m http.server 8000
```

Otwórz `http://localhost:8000` w **dwóch kartach** (albo w dwóch różnych przeglądarkach) i sparuj je przez **kopiuj/wklej**. Adres `localhost` przeglądarka traktuje jako bezpieczny.

Z telefonu adres `http://192.168.x.x:8000` **nie zadziała**, bo nie jest to HTTPS (brak Web Crypto i aparatu). Do testów na urządzeniach użyj GitHub Pages.

Test automatyczny (wymaga Node.js i Playwright):

```bash
LANG=C.UTF-8 node tests/e2e.js          # domyślnie plik 64 MB
MB=400 LANG=C.UTF-8 node tests/e2e.js   # większy plik
```

Test sprawdza m.in.: dekodowanie QR, odrzucenie kodu z innej sesji, zgodność kodów weryfikacyjnych, blokadę przed potwierdzeniem, sumy SHA-256 po transferze w obie strony, plik pusty, odrzucenie i anulowanie, sanityzację nazw oraz brak błędów CSP.

## 7. Znane ograniczenia

- **Bardzo duże pliki na iPhonie/iPadzie.** Na Androidzie (Chrome) odbierany plik trafia do prywatnego magazynu przeglądarki (OPFS) na dysku, więc rozmiar ogranicza głównie wolne miejsce. Przez chwilę potrzeba go około 2× tyle, ile ma plik: kopia w OPFS plus kopia w „Pobranych”. Safari w starszych wersjach iOS nie obsługuje zapisu do OPFS z głównego wątku, więc plik jest składany w pamięci RAM. Pliki rzędu 1–2 GB mogą wtedy zamknąć kartę. Duże filmy najlepiej **wysyłać z** iPhone'a, a odbierać na Androidzie lub komputerze.
- **Aplikacja musi być na wierzchu.** Gdy przełączysz aplikację albo zablokujesz ekran, telefon usypia stronę i połączenie może się zerwać. Przerwanego transferu nie da się wznowić, trzeba wysłać plik od nowa.
- **Izolacja klientów Wi-Fi.** Sieci gościnne, hotelowe i firmowe często blokują ruch między urządzeniami. Wtedy użyj hotspotu z telefonu.
- **mDNS.** Przeglądarki ukrywają lokalne adresy IP pod nazwami `*.local`. Niektóre routery blokują multicast i wtedy połączenie się nie uda. Pomaga włączenie STUN w „Opcjach zaawansowanych” albo hotspot. Zwykle pomaga też to, że skanujące urządzenie ma już zgodę na aparat, bo wtedy Chrome podaje prawdziwy adres.
- **Brak serwera TURN** (celowo). Urządzenia w różnych sieciach, za restrykcyjnym NAT, mogą się nie połączyć.
- **Jeden plik naraz w każdym kierunku.** Pozostałe czekają w kolejce. Foldery nie są obsługiwane (można wybrać wiele plików).
- **iOS a automatyczne pobieranie.** Safari może pokazać pytanie o pobranie albo wymagać naciśnięcia **Zapisz plik**. Plik ląduje w aplikacji *Pliki → Pobrane*.
- **Nagłówki bezpieczeństwa.** GitHub Pages nie pozwala ustawiać nagłówków HTTP, a `frame-ancestors` nie działa w meta tagu. Teoretycznie stronę można więc osadzić w ramce na innej domenie, ale bez zeskanowania Twojego kodu nie da się z nią połączyć.
- Suma kontrolna to SHA-256 z listy skrótów fragmentów, a nie standardowe `sha256sum`.

## 8. Co można ulepszyć

- Wznawianie przerwanych transferów (od ostatniego potwierdzonego fragmentu).
- Strumieniowe pobieranie przez service worker (zapis bez trzymania pliku w RAM na iOS).
- Wysyłanie folderów (np. pakowanie do ZIP w locie) i podgląd zdjęć przed akceptacją.
- Kilka plików równolegle oraz automatyczny dobór rozmiaru fragmentu do prędkości łącza.
- Opcja „zapamiętaj urządzenie” (zaufany certyfikat drugiego urządzenia), żeby przy kolejnych sesjach nie porównywać kodu. Kosztem pełnej jednorazowości.
- Wersja angielska interfejsu.
