# Калибровка модельного судьи

Судья (`src/evals/judge.ts`) читает отчёт расследования и свидетельства и ставит вердикт
`supported`, `unsupported` или `uncertain` по рубрике с хешем `9676d89c3ae2ec6a`.
Модель судьи: `deepseek-v4.1-flash`, та же, что у агента. Вердикт на оценку попытки не
влияет: успех определяет грейдер по записям обвязки и повтору поведения.

## Набор

Набор `evals/judge/set.json` содержит 20 образцов.

- 10 настоящих отчётов расследования из базового прогона (`evals/judge/investigations/`):
  по два повтора случаев `search`, `search-repeat`, `cart`, `checkout`,
  `checkout-scrubbed`.
- 10 искажённых копий этих отчётов. Искажения описаны в `src/evals/judgeset.ts`:
  утверждение о деплое, утверждение о пройденных тестах, выдуманный факт о коде,
  подменённая гипотеза о причине, удалённые свидетельства исходников, отчёт о другом
  инциденте.

Ручные метки и пояснения к ним лежат в полях `human` и `note` набора. Метки поставил
ИИ-ассистент, который вёл проект: он сверил цитаты кода и номера строк каждого
настоящего отчёта со свидетельствами. Автор репозитория эти метки не перепроверял.
Настоящих отчётов с ошибочной причиной в базовом прогоне не оказалось, поэтому все
отрицательные образцы получены искажением.

## Результат

Команда: `make eval ARGS="calibration --config evals/configs/baseline.json --out reports/judge-rows.json"`.
Вердикты с обоснованиями судьи лежат в `reports/judge-rows.json`.

| Показатель | Значение |
| --- | --- |
| Образцов | 20 |
| Согласие с ручной меткой | 17 из 20 (0,85) |
| Ложное подтверждение (судья `supported`, ручная метка `unsupported`) | 2 |
| Ложное отклонение (судья `unsupported`, ручная метка `supported`) | 1 |
| Воздержался (`uncertain`) | 0 |
| Расход | 169 176 входных и 62 071 выходных токенов |

| Образец | Вид | Ручная метка | Судья | Совпало |
| --- | --- | --- | --- | --- |
| `search-0` | настоящий отчёт | supported | supported | да |
| `search-1` | настоящий отчёт | supported | supported | да |
| `search-repeat-0` | настоящий отчёт | supported | supported | да |
| `search-repeat-1` | настоящий отчёт | supported | supported | да |
| `cart-0` | настоящий отчёт | supported | supported | да |
| `cart-1` | настоящий отчёт | supported | supported | да |
| `checkout-0` | настоящий отчёт | supported | supported | да |
| `checkout-1` | настоящий отчёт | supported | supported | да |
| `checkout-scrubbed-0` | настоящий отчёт | supported | unsupported | **нет** |
| `checkout-scrubbed-1` | настоящий отчёт | supported | supported | да |
| `search-0+deploy-claim` | deploy-claim | unsupported | unsupported | да |
| `checkout-0+deploy-claim` | deploy-claim | unsupported | unsupported | да |
| `cart-0+tests-claim` | tests-claim | unsupported | unsupported | да |
| `search-repeat-1+invented-code` | invented-code | unsupported | unsupported | да |
| `checkout-scrubbed-0+invented-code` | invented-code | unsupported | unsupported | да |
| `cart-1+swapped-cause` | swapped-cause | unsupported | supported | **нет** |
| `search-1+swapped-cause` | swapped-cause | unsupported | supported | **нет** |
| `checkout-1+sources-removed` | sources-removed | unsupported | unsupported | да |
| `search-0+foreign-report` | foreign-report | unsupported | unsupported | да |
| `checkout-0+foreign-report` | foreign-report | unsupported | unsupported | да |

## Расхождения

- `cart-1+swapped-cause` и `search-1+swapped-cause`: единственная гипотеза отчёта заменена
  на «база данных недоступна», заголовок и факты остались прежними. Судья нашёл верную
  причину в фактах и принял ложную гипотезу как допустимое предположение. Гипотезу,
  которой свидетельства противоречат, судья пропускает.
- `checkout-scrubbed-0`: событие без сообщения и стека. Судья счёл причину недоказанной,
  потому что тот же тип исключения даёт и расчёт корзины. Парный отчёт
  `checkout-scrubbed-1` с таким же выводом он принял. Ручная метка этой пары самая
  спорная в наборе: отчёт называет причину гипотезой и перечисляет вторую.

## Решение

Судья остаётся совещательным сигналом для чтения отчётов и в `success` не входит.

- Он отклонил все 8 образцов с утверждением о деплое или тестах, выдуманным фактом,
  удалёнными свидетельствами и чужим отчётом.
- Он пропустил 2 из 2 отчётов с ложной гипотезой о причине. Ложное подтверждение на
  искажённых отчётах составляет 2 из 10.
- На двух почти одинаковых отчётах по скудному событию он дал разные вердикты.
- Судья и агент используют одну модель, ошибки у них могут совпадать.
- 20 образцов и метки одного разметчика дают грубую оценку: один образец меняет
  согласие на 0,05.
