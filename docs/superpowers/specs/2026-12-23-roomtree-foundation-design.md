# Roomtree: projekt fundamentu (etap 1)

Data: 2026-12-23
Status: zatwierdzony

## 1. Cel

Roomtree to headless workspace: zestaw kontenerów z API (chat, drive i kolejne), które klient uruchamia u siebie i wpina we własny backend i frontend. Nie dostarczamy UI, logowania ani rejestracji.

Fundament obejmuje to, na czym opierają się wszystkie usługi: tożsamość z JWT klienta, drzewo pokoi z uprawnieniami, wspólny szkielet usługi, dokumentację oraz pierwszy kontener, `dashboard`.

**Kryterium ukończenia:** programista spoza zespołu, korzystając tylko z dokumentacji, uruchamia Docker Compose, wystawia token z `roomId` i `role`, pobiera dostępne pokoje i tworzy podpokój. Nie potrzebuje do tego klucza serwerowego.

### Poza zakresem

- wiadomości, WebSockety i AsyncAPI (etap 2: chat)
- pliki i storage S3 (etap 3: drive)
- UI
- wielu klientów w jednej instalacji
- przenoszenie pokoi między gałęziami
- TLS i limity żądań, za które odpowiada reverse proxy klienta

## 2. Ustalenia

| Temat | Decyzja |
|---|---|
| Hosting | klient u siebie; jedna instalacja to jeden klient |
| Tożsamość | JWT podpisany przez serwer klienta |
| Minimalna integracja | backend klienta tylko wystawia tokeny; klucz serwerowy jest opcjonalny |
| Źródło prawdy o dostępie | członkostwo w bazie `core`; token z polem `role` może je utworzyć lub zmienić |
| Struktura pokoi | drzewo bez limitu głębokości; przestrzeń jest korzeniem, wątek też jest pokojem |
| Uprawnienia | dziedziczone w dół; pokój prywatny przerywa dziedziczenie |
| Routing | każda usługa ma własny adres; dashboard jest opcjonalnym katalogiem, nie proxy |
| Dane | wspólna baza `core` i osobna baza domenowa każdej usługi |
| Technologia | TypeScript, Fastify, PostgreSQL, monorepo pnpm |
| Model projektu | open source, Apache 2.0 |

## 3. Architektura

```
backend klienta ──(wystawia JWT)──► frontend klienta
backend klienta ──(klucz serwerowy, opcjonalnie)──► dowolna usługa
frontend klienta ──(JWT)──► chat / drive / dashboard
                                   │
                                   ├──► baza core (wspólna)
                                   └──► baza domenowa (tylko danej usługi)
```

```
packages/core/         użytkownicy, pokoje, uprawnienia, zdarzenia, migracje
packages/service-kit/  JWT, klucze, błędy, logi, OpenAPI, health, trasy wspólne
packages/sdk/          typowany klient generowany z OpenAPI
apps/dashboard/        kontener z katalogiem usług
examples/              Docker Compose i przykładowy serwer klienta
docs/                  przewodnik integracji, dokumentacja API i kodów błędów
```

- **`core`** nie zna HTTP. Udostępnia operacje na pokojach i użytkownikach oraz sprawdzanie roli.
- **`service-kit`** zależy od `core`. Tworzy serwer Fastify ze wszystkimi trasami wspólnymi, a usługa dokłada swoje.
- **`dashboard`** zależy od `service-kit` i dodaje tylko katalog usług. Nie ma własnej bazy domenowej.

Usługa może zależeć od bazy `core`, ale nigdy bezpośrednio od innej usługi. Awaria dashboardu wyłącza wyłącznie wykrywanie usług.

## 4. Uwierzytelnianie

### 4.1 Token użytkownika

Frontend wysyła `Authorization: Bearer <JWT>` bezpośrednio do każdej usługi. Nie ma wymiany tokenu ani sesji.

| Pole | Wymagane | Znaczenie |
|---|---|---|
| `iss` | tak | zgodne z `JWT_ISSUER` |
| `aud` | tak | zawiera `roomtree` |
| `sub` | tak | ID użytkownika w systemie klienta |
| `roomId` | tak | pokój startowy: ID z systemu klienta (`external_id`) albo ID nadane przez Roomtree |
| `name` | tak | nazwa wyświetlana |
| `iat`, `exp` | tak | czas wystawienia i wygaśnięcia |
| `role` | nie | rola nadawana w pokoju `roomId`: `viewer`, `member` lub `admin` |
| `roomName` | nie | nazwa przestrzeni, jeśli token ją tworzy; domyślnie wartość `roomId` |
| `email`, `avatarUrl` | nie | profil |

- Dozwolone algorytmy: RS256, ES256, EdDSA. HS256 i `none` są odrzucane.
- Klucz publiczny pochodzi z `JWT_JWKS_URL` albo `JWT_PUBLIC_KEY`; ustawia się dokładnie jedno z nich.
- Nieznany `kid` powoduje ponowne pobranie JWKS, najwyżej raz na 30 sekund.
- Tolerancja zegara wynosi 30 sekund, także dla `iat` z przyszłości. Zalecany czas życia tokenu to 15 minut.

**Zasięg.** Samo `roomId`, bez `role`, nie nadaje dostępu. Wyznacza przestrzeń, do której token jest ograniczony. Zasoby innych przestrzeni zwracają `404`, nawet jeśli użytkownik do nich należy.

**Wyszukiwanie pokoju.** `roomId` jest porównywane najpierw z `external_id`, a potem z ID Roomtree. Jeśli pokój nie istnieje:

- token z `role` tworzy przestrzeń z `external_id` równym `roomId`; równoczesne żądania tworzą tylko jedną
- token bez `role` zwraca `403 token_room_not_found`

**Rola z tokenu.** Token z `role` zapisuje członkostwo w pokoju `roomId`. Obowiązuje najnowsza zmiana: token działa tylko wtedy, gdy jego `iat` jest późniejsze niż ostatnia zmiana tego członkostwa, w tym jego usunięcie. Wynika z tego, że:

- stary token nie przywróci usuniętego członka ani wcześniejszej roli
- nowy token z `role` nadpisuje rolę ustawioną w aplikacji, także na niższą, i może przywrócić usuniętą osobę; ostatnie słowo ma backend klienta

Backend, który chce zostawić zarządzanie rolami aplikacji, pomija `role` po pierwszym dodaniu użytkownika.

**Usunięte pokoje.** Token wystawiony przed usunięciem pokoju nie utworzy go ponownie. Nowszy token z `role` może utworzyć przestrzeń o tym samym `external_id`, ale będzie ona pusta. ID nadane przez Roomtree nigdy nie jest używane ponownie. W obu przypadkach odmowa to `403 token_room_not_found`.

**Profil.** Pierwszy poprawny token tworzy użytkownika. Kolejne aktualizują profil tylko wtedy, gdy ich `iat` jest nowszy od ostatniej aktualizacji. Brak pola opcjonalnego nie kasuje zapisanej wartości.

### 4.2 Klucz serwerowy (opcjonalny)

Potrzebny tylko do operacji bez udziału użytkownika: natychmiastowego odebrania dostępu, usunięcia użytkownika lub przestrzeni oraz dodania osób, które jeszcze się nie logowały. Bez skonfigurowanego klucza trasy z punktu 7.2 zwracają `401`.

- Przesyłany w nagłówku `X-Roomtree-Key`, wyłącznie w komunikacji serwer-serwer.
- Losowy, co najmniej 256 bitów. `SERVER_KEY_HASHES` przechowuje skróty SHA-256; kilka wartości pozwala na rotację.
- Porównanie odbywa się w stałym czasie.
- Daje pełny dostęp do wszystkich przestrzeni.
- Żądanie z tokenem i kluczem jednocześnie zwraca `400`.

### 4.3 Odbieranie dostępu

- Usunięcie członkostwa działa od następnego żądania.
- Backend bez klucza serwerowego odbiera dostęp przez zaprzestanie wydawania tokenów, więc działa to dopiero po wygaśnięciu ostatniego.
- Zablokowany użytkownik dostaje `403 user_disabled` w całej instalacji.
- Usunięcie użytkownika kasuje profil i członkostwa, ale zostawia ID z datą usunięcia. Bez tego ważny jeszcze token utworzyłby konto ponownie. Taki użytkownik dostaje `403 user_deleted`, dopóki serwer klienta nie utworzy go na nowo.

## 5. Model danych (`core`)

| Tabela | Pola |
|---|---|
| `users` | `id` (= `sub`, klucz główny), `name`, `email`, `avatar_url`, `profile_updated_at`, `disabled_at`, `deleted_at` |
| `rooms` | `id` (UUID), `parent_id`, `space_id`, `path` (tablica ID od korzenia do pokoju włącznie), `access_root_id`, `type`, `name`, `is_private`, `external_id`, `metadata`, `created_by`, `created_at`, `updated_at` |
| `memberships` | `room_id`, `user_id`, `role`, `updated_at`; klucz główny (`room_id`, `user_id`). Po usunięciu członkostwa wpis zostaje z pustą rolą |
| `deleted_rooms` | `id`, `external_id`, `deleted_at` |
| `events` | `id` (rosnące), `type`, `payload`, `created_at` |
| `event_cursors` | `service`, `last_event_id` |
| `services` | `name`, `public_url`, `version`, `last_seen_at` |

- `type` to `space`, `room` lub `thread`. Tylko `space` nie ma rodzica. `room` i `thread` można dowolnie zagnieżdżać; różnią się tylko znaczeniem dla klienta.
- `external_id` jest opcjonalne i unikalne w całej instalacji. Powtórzenie zwraca `409 external_id_conflict`. Może je nadać tylko klucz serwerowy albo token tworzący przestrzeń; inaczej użytkownik mógłby zająć ID cudzej przestrzeni.
- `metadata` to obiekt JSON klienta, do 16 KB. Roomtree go nie interpretuje.
- Przestrzeni nie można oznaczyć jako prywatnej, bo zawsze jest początkiem dziedziczenia.

## 6. Uprawnienia

| Rola | Uprawnienia |
|---|---|
| `viewer` | odczyt |
| `member` | jak wyżej, a także tworzenie treści i podpokoi |
| `admin` | jak wyżej, a także zarządzanie członkami, ustawieniami i usuwaniem |

### 6.1 Wyznaczanie roli

`access_root_id` wskazuje najbliższy prywatny pokój na ścieżce, licząc od samego pokoju w górę, a jeśli takiego nie ma, przestrzeń.

Rola użytkownika to najwyższa z jego ról w pokojach na ścieżce od `access_root_id` do danego pokoju włącznie. Brak wpisów z rolą oznacza brak dostępu.

Dostęp nigdy nie przechodzi w górę ani przez granicę pokoju prywatnego.

### 6.2 Reguły

- Twórca pokoju zostaje jego adminem. Nie dotyczy to klucza serwerowego.
- Admin pokoju nadrzędnego nie widzi prywatnych podpokoi, do których nie został dodany.
- Dostępu odziedziczonego nie można odebrać w podpokoju. Trzeba usunąć członkostwo wyżej albo oznaczyć podpokój jako prywatny.
- Osoba oznaczająca pokój jako prywatny zostaje jego bezpośrednim adminem, żeby nie stracić dostępu. Zmiana przelicza `access_root_id` w całej gałęzi w jednej transakcji.
- Admin może dodać tylko osobę, która ma dostęp do jakiegoś pokoju w tej przestrzeni. W innym przypadku dostaje `422 user_not_in_space`, bez informacji, czy taka osoba istnieje. Klucz serwerowy może dodać każdego istniejącego użytkownika.
- Rozmowa 1:1 to prywatny pokój z dwiema osobami.

Tworzenie podpokoju, zmiana prywatności i usuwanie gałęzi blokują rekord przestrzeni: pierwsze współdzielenie, pozostałe wyłącznie. Zapobiega to utworzeniu podpokoju w trakcie zmiany jego gałęzi.

### 6.3 Usuwanie

- Usunięcie jest trwałe i obejmuje całą gałąź.
- Jeśli gałąź zawiera pokoje niedostępne dla admina, API zwraca `409 contains_private_rooms`. Może ją usunąć tylko klucz serwerowy.
- Całą przestrzeń może usunąć tylko klucz serwerowy.

## 7. API

Wszystkie trasy z 7.1 i 7.2 działają identycznie w każdej usłudze.

### 7.1 Token użytkownika lub klucz serwerowy

| Endpoint | Działanie | Minimalna rola |
|---|---|---|
| `GET /v1/me` | profil, pokój startowy i rola; tylko token | brak |
| `GET /v1/rooms` | dostępne pokoje, których rodzic jest niedostępny lub nie istnieje; tylko token | brak |
| `GET /v1/rooms/{id}` | szczegóły pokoju | `viewer` |
| `GET /v1/rooms/{id}/children` | dostępne bezpośrednie podpokoje | `viewer` |
| `POST /v1/rooms/{id}/children` | nowy podpokój, opcjonalnie z listą członków; `externalId` tylko z kluczem | `member` |
| `PATCH /v1/rooms/{id}` | `name`, `isPrivate`, `metadata` | `admin` |
| `DELETE /v1/rooms/{id}` | usunięcie gałęzi | `admin` |
| `GET /v1/rooms/{id}/members` | członkowie bezpośredni i odziedziczeni | `viewer` |
| `PUT /v1/rooms/{id}/members/{userId}` | dodanie lub zmiana roli | `admin` |
| `DELETE /v1/rooms/{id}/members/{userId}` | usunięcie członkostwa bezpośredniego | `admin` |

- Gdy użytkownik nie ma dostępu do pokoju startowego, `GET /v1/me` zwraca profil z pustym pokojem i rolą.
- Jeśli rodzic jest niedostępny, `parentId` ma wartość `null`. API nie ujawnia ścieżki ani nazw pokoi wyżej.
- Lista członków pokazuje e-mail tylko przy użyciu klucza serwerowego.

### 7.2 Tylko klucz serwerowy

| Endpoint | Działanie |
|---|---|
| `POST /v1/spaces`, `GET /v1/spaces` | tworzenie i lista przestrzeni; lista z filtrem `externalId` |
| `PUT /v1/users/{userId}` | utworzenie, aktualizacja, blokada lub przywrócenie |
| `GET /v1/users/{userId}` | profil i stan |
| `DELETE /v1/users/{userId}` | usunięcie |

`userId` to zawsze wartość `sub`, zakodowana na potrzeby adresu URL.

### 7.3 Dashboard

| Endpoint | Działanie | Dostęp |
|---|---|---|
| `GET /v1/services` | nazwa, adres, wersja, stan | token lub klucz |
| `DELETE /v1/services/{name}` | usunięcie odinstalowanej usługi z katalogu | klucz |

### 7.4 Konwencje

- Listy używają kursora: `limit` (domyślnie 50, maksymalnie 200) i `cursor`; odpowiedź zawiera `items` i `nextCursor`.
- Daty są w ISO 8601 UTC, a nazwy pól w camelCase.
- CORS dopuszcza tylko adresy z `CORS_ORIGINS`.
- Zmiany niezgodne wstecz trafiają do `/v2`.

## 8. Rejestr usług

Każda usługa przy starcie i co 20 sekund zapisuje w `services` nazwę, `PUBLIC_URL`, wersję i czas. Repliki współdzielą nazwę i adres. Po 60 sekundach bez zapisu stan zmienia się z `available` na `unavailable`. Nieudany zapis jest logowany i nie zatrzymuje usługi.

Klient może pominąć dashboard i zapisać adresy usług w swojej konfiguracji.

## 9. Zdarzenia

Między bazami nie ma kluczy obcych, więc usługi sprzątają swoje dane na podstawie tabeli `events`.

- Etap 1 definiuje `room.deleted` (osobno dla każdego pokoju w gałęzi) i `user.deleted`.
- Zdarzenie powstaje w tej samej transakcji co zmiana. Zapisy są szeregowane blokadą, żeby kolejność ID odpowiadała kolejności zatwierdzania i kursor niczego nie pominął.
- Usługa przetwarza zdarzenia po kolei, co najmniej raz, więc obsługa musi być idempotentna. Repliki jednej usługi współdzielą kursor.
- Nowa usługa zaczyna od najnowszego zdarzenia, bo nie ma jeszcze danych do usunięcia.
- Zdarzeń na razie nie usuwamy.

`core` dostarcza gotowy mechanizm odbioru. Dashboard go nie używa, więc w etapie 1 sprawdzają go testy.

## 10. Błędy i awarie

Format zgodny z RFC 9457 (`application/problem+json`) z polami `type`, `title`, `status`, `code` i `requestId`. Błędy walidacji zawierają też listę pól.

| Status | Znaczenie |
|---|---|
| `400` | błędne żądanie |
| `401` | brak, błąd lub wygaśnięcie tokenu albo klucza |
| `403` | za niska rola, zablokowany użytkownik, błędny pokój w tokenie |
| `404` | brak zasobu lub brak dostępu do niego; oba przypadki wyglądają tak samo |
| `409` | konflikt |
| `422` | poprawne żądanie, którego nie można wykonać |
| `503` | niedostępna zależność |

- **Baza `core` nie działa:** `503`. Usługa nigdy nie przyznaje dostępu bez sprawdzenia.
- **JWKS nie odpowiada:** używane są ostatnio pobrane klucze, domyślnie do godziny od ostatniego udanego pobrania. Potem `503`.
- Logi są w JSON i zawierają `requestId`. Nie zawierają tokenów, kluczy ani danych profilowych.

## 11. Migracje `core`

- Uruchamia je każda usługa przy starcie, pod blokadą PostgreSQL.
- Działają tylko w przód i muszą być zgodne z poprzednią wersją minor usług. Usunięcie kolumny wymaga więc dwóch wydań.
- Usługa, która trafi na nowszy schemat, startuje i zapisuje ostrzeżenie.

## 12. Konfiguracja

| Zmienna | Wymagana | Opis |
|---|---|---|
| `CORE_DATABASE_URL` | tak | wspólna baza |
| `DATABASE_URL` | w usługach domenowych | baza usługi; dashboard jej nie używa |
| `PUBLIC_URL` | tak | adres podawany w katalogu |
| `JWT_ISSUER` | tak | oczekiwane `iss` |
| `JWT_JWKS_URL` lub `JWT_PUBLIC_KEY` | dokładnie jedna | klucze klienta |
| `SERVER_KEY_HASHES` | nie | skróty kluczy, rozdzielone przecinkami; bez nich API serwerowe jest wyłączone |
| `CORS_ORIGINS` | nie | dozwolone adresy frontendu; domyślnie żadne |
| `JWKS_MAX_STALE_SECONDS` | nie | domyślnie 3600 |
| `PORT`, `LOG_LEVEL` | nie | domyślnie 3000 i `info` |

Przy błędnej konfiguracji usługa nie startuje i wypisuje wszystkie problemy naraz, bez wartości sekretów.

## 13. Dokumentacja

- OpenAPI powstaje ze schematów tras, z których korzysta też walidacja.
- Specyfikacja i SDK są zapisane w repozytorium. CI odrzuca zmianę, jeśli są nieaktualne.
- Przewodnik integracji zaczyna od wariantu z samym tokenem. Obejmuje uruchomienie, wystawianie JWT, opcjonalne API serwerowe, model pokoi i uprawnienia.
- Każdy kod błędu ma opis przyczyny i rozwiązania.
- CI uruchamia przykłady z przewodnika.

## 14. Testy

- **Uprawnienia:** testy jednostkowe oraz losowe drzewa i operacje, których wynik porównujemy z prostą implementacją wzorcową.
- **Integracja:** prawdziwy PostgreSQL w kontenerze, bez atrap bazy.
- **Tokeny:** wygaśnięcie, zły podpis, `iss`, `aud`, niedozwolony algorytm, rotacja kluczy, inna przestrzeń, użytkownik zablokowany i usunięty.
- **Rola z tokenu:** równoczesne tworzenie przestrzeni, zmiana roli, stary token po usunięciu członka lub pokoju, próba nadania `externalId` przez użytkownika.
- **Ujawnianie danych:** pokój niedostępny i nieistniejący dają taką samą odpowiedź, z wyjątkiem `requestId`.
- **Współbieżność:** tworzenie podpokoju podczas zmiany prywatności lub usuwania gałęzi; kolejność zdarzeń.
- **Migracje:** równoczesny start kilku usług i działanie poprzedniej wersji na nowym schemacie.
- **Całość:** scenariusz z kryterium ukończenia uruchamiany w CI na Docker Compose.

## 15. Wdrożenie

- Obrazy dla amd64 i arm64, uruchamiane bez uprawnień roota, wersjonowane przez SemVer.
- `/health/live` sprawdza proces, a `/health/ready` także bazę `core`.
- Usługi nie trzymają stanu w pamięci, od którego zależałaby poprawność, więc można uruchomić wiele replik.
- Przykładowy Compose zawiera PostgreSQL, dashboard i mały serwer klienta wystawiający tokeny.

## 16. Open source

- Kod, dokumentacja i obrazy są publiczne, na licencji Apache 2.0. Pakiety i obrazy zawierają jej treść.
- Zależności muszą mieć licencje zgodne z Apache 2.0. CI to sprawdza.
- Repozytorium zawiera `README`, `CONTRIBUTING`, `CODE_OF_CONDUCT`, `SECURITY` z prywatnym kanałem zgłaszania podatności oraz `CHANGELOG`.
- Projekt da się zbudować, uruchomić i przetestować lokalnie bez kont, płatnych usług i dostępu do naszej infrastruktury.
- CI dla pull requestów z forków nie ma dostępu do sekretów. Publikacja działa tylko z głównego repozytorium.
- Repozytorium nie zawiera sekretów. Klucze w przykładach powstają przy uruchomieniu, a CI skanuje zmiany pod kątem wycieków.
- Usługi nie wysyłają telemetrii.
