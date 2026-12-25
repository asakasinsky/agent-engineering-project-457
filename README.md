# Оценка и улучшение агента

[![hexlet-check](https://github.com/asakasinsky/agent-engineering-project-457/actions/workflows/hexlet-check.yml/badge.svg)](https://github.com/asakasinsky/agent-engineering-project-457/actions)
[![CI](https://github.com/asakasinsky/agent-engineering-project-457/actions/workflows/ci.yml/badge.svg)](https://github.com/asakasinsky/agent-engineering-project-457/actions/workflows/ci.yml)

Репозиторий хранит агента разбора инцидентов и эвалы для него. Агент получает событие ошибки приложения [incident-lab](https://github.com/hexlet-components/incident-lab), запускает агента на OpenAI Agents SDK и доводит событие до issue и PR в GitHub. Агент читает событие и исходники, пишет регрессионный тест и исправление. Код программы управляет этапами, проверяет отчёт агента и результаты проверок, публикует issue и PR.

Учебный проект Хекслета: https://ru.hexlet.io/programs/agent-engineering

## Источник агента

Агент перенесён из репозитория первого проекта:

- URL: https://github.com/asakasinsky/agent-engineering-project-453
- SHA: `48d6c0f732b3c396f4c9b0b5a4566e4c5a8f3ad5`

Базовая версия до изменений агента, разметки и грейдеров: коммит переноса `b2f16153774562b4388ef33f14b962a1757f8531`. Команда `git checkout b2f1615` восстанавливает её. Локальный и живой проходы базовой версии со ссылками на issue, PR и CI описаны в `reports/baseline.md`.

Перенесены исходники, тесты, зависимости, файлы сборки и CI. Контракт первого проекта лежит в `docs/incident-agent-contract.md`, контракт этого проекта в `docs/contracts.md`. Отчёт о настоящем проходе первого проекта остался в исходном репозитории: [reports/final.md](https://github.com/asakasinsky/agent-engineering-project-453/blob/48d6c0f732b3c396f4c9b0b5a4566e4c5a8f3ad5/reports/final.md).

## Стек

- TypeScript на Node 26. Node запускает файлы `.ts` без сборки.
- OpenAI Agents SDK `@openai/agents` 0.22.0, агентный цикл исполняет его `Runner`.
- pnpm 12.11.2, тесты на `node --test`, проверка типов `tsc`, линтер `oxlint`, форматер `oxfmt`.

## Установка

Нужны Git, `make`, Node 26 и pnpm 12.11.2. Версии Node и pnpm записаны в `mise.toml`, команда `mise install` ставит обе.

```bash
git clone https://github.com/asakasinsky/agent-engineering-project-457.git
cd agent-engineering-project-457
make setup
```

Ключи читаются из переменных окружения. Команда `make run` дополнительно читает файл `.env` из корня репозитория, в Git он не попадает.

| Переменная | Назначение |
| --- | --- |
| `OPENAI_API_KEY` | ключ модели для `model.provider=openai` |
| `MODEL_API_KEY` | ключ модели для `model.provider=compatible` |
| `GITHUB_TOKEN` | fine-grained token на свой репозиторий приложения: Contents, Issues и Pull requests на запись, Checks на чтение |
| `APP_PNPM_STORE` | хранилище пакетов приложения, по умолчанию `var/pnpm-store` |
| `WORK_DIR` | каталог рабочих копий приложения, по умолчанию `var/work` |
| `HOST`, `PORT` | адрес HTTP-адаптера, по умолчанию `0.0.0.0` и `8080` |

## Стенд приложения и нагрузка

Приложение создаётся из шаблона incident-lab кнопкой **Use this template** и клонируется рядом. Команды выполняются в каталоге приложения, для них нужен Docker Compose.

```bash
RELEASE=$(git rev-parse HEAD) RUN_ID=first-run make up
RUN_ID=first-run make traffic
make events
```

`make traffic` шлёт запросы, часть из них заканчивается ошибкой. События Sentry SDK лежат в `var/events.jsonl` приложения, `make events` печатает их. Поле `release` события равно SHA приложения.

## Запуск workflow

Вход описывает один инцидент. Образец лежит в `examples/run-input.json`. Поля `phase` и `statePath` описаны в `docs/incident-agent-contract.md`.

1. Скопируйте образец в `var/run-input.json`.
2. Впишите в `repository.url` адрес своего репозитория приложения, в `repository.ref` его SHA.
3. Замените `event` строкой из `var/events.jsonl` приложения.
4. Впишите модель в `model` и свой репозиторий в `github.repository`.

Расследование с созданием issue:

```bash
make run INPUT=var/run-input.json ARGS="--phase investigate"
```

Полный проход до PR и результата CI:

```bash
make run INPUT=var/run-input.json ARGS="--phase repair"
```

Результат CI для уже открытого PR, без обращения к модели:

```bash
make run INPUT=var/run-input.json ARGS="--phase ci"
```

Ключ `--dry-run` выполняет локальную работу без запросов к GitHub и без записи в файл состояния. Команда печатает итог и путь к журналу `var/runs/<время>-<ключ инцидента>.json`. В журнале лежат вызовы инструментов с результатами, отчёты агента, результаты проверок и ссылки.

Поле `stop` называет исход:

| Код | Исход |
| --- | --- |
| `ISSUE_OPENED`, `INVESTIGATED` | расследование закончено, issue создано или GitHub не задан |
| `PR_OPENED`, `CI_FAILED`, `CI_PENDING` | PR открыт, CI опубликованного коммита прошёл, упал или ещё идёт. Успех требует завершения проверок `check` и `lint`, другой список задаёт `github.checks` |
| `VERIFIED_LOCAL`, `DRY_RUN` | исправление проверено локально, записи в GitHub нет |
| `NEEDS_CONTEXT` | агенту не хватило материала для вывода о причине |
| `REGRESSION_NOT_REPRODUCED` | новый тест не упал на исходной версии |
| `CHECKS_FAILED`, `VERIFICATION_FAILED` | тесты, линтер или проверка поведения кандидата не прошли |
| `PROTECTED_FILE_CHANGED` | код кандидата при исполнении изменил защищённый файл, коммит не создан |
| `GITHUB_REQUEST_FAILED` | GitHub не ответил или отказал, причина лежит в `detail` |
| `REPOSITORY_URL_DENIED` | адрес репозитория содержит логин, токен или запрещённый транспорт |
| `INTERNAL_ERROR` | непредвиденный сбой, полученные до него части результата сохранены |
| `TURN_BUDGET`, `TOOL_BUDGET`, `MODEL_BUDGET`, `TIME_BUDGET` | исчерпан лимит |

Остальные коды перечислены в `docs/incident-agent-contract.md`.

### Этапы полного прохода

1. Программа создаёт отдельную рабочую копию приложения от исходного SHA и ставит в неё зависимости.
2. Проверка поведения воспроизводит дефект на исходной версии.
3. Агент расследует инцидент инструментами чтения. Программа проверяет отчёт и создаёт issue.
4. Агент пишет регрессионный тест и исправление, запускает проверки приложения.
5. Программа возвращает исходный код `src` и `public`, оставляет новый тест и запускает его: тест должен упасть на проверке поведения.
6. Программа запускает `make test` и `make lint` кандидата и сверяет, что защищённые файлы не изменились. Затем она фиксирует локальный коммит и проверяет его поведение на пустой базе данных.
7. Программа публикует ветку `incident/<ключ>` и PR, затем ждёт CI опубликованного коммита.

Повторный запуск находит issue по ключу инцидента и PR по ветке, дубли не создаются. Когда ответ GitHub на запись потерян, программа сначала сверяет состояние репозитория и повторяет запись только после подтверждения, что её нет. Файл из `statePath` хранит ключ, релиз, стадию и ссылки. Он относится к одной версии приложения: для другого SHA программа останавливается с `STATE_INPUT_MISMATCH`, поэтому новому SHA задайте новый `statePath`.

## Эвалы

Корпус, разметка и единицы оценки описаны в `evals/README.md`. Команды читают ключ
модели из `.env`.

```bash
make eval ARGS="labels"                       # разметка: целевые запросы падают на исходных версиях
make eval ARGS="graders --out reports/graders.md"   # таблица принятия грейдера
make eval ARGS="suite --config evals/configs/baseline.json --split dev --repeats 3 --out var/evals/baseline.json"
make eval ARGS="suite --config evals/configs/unrouted-investigation.json --split dev --repeats 3 --out var/evals/candidate.json"
make eval ARGS="compare var/evals/baseline.json var/evals/candidate.json"
make eval ARGS="calibration --config evals/configs/baseline.json --out reports/judge-rows.json"   # судья на наборе с ручными метками
make eval ARGS="judge var/runs/<запись>.json --config evals/configs/baseline.json"
make eval ARGS="calibrate examples/calibration-input.json"
```

`suite` запускает каждый случай с `dryRun=true` в новой рабочей копии и с новой базой,
после каждой попытки пишет файл `<out>.partial` и при повторном запуске продолжает с
него. Ключи `--max-attempts`, `--max-model-calls` и `--max-minutes` ограничивают
запуск: при остановке отчёт содержит выполненные попытки и код `ATTEMPT_BUDGET`,
`MODEL_BUDGET` или `TIME_BUDGET`. Отчёт хранит версии агента, приложения, корпуса,
разметки, грейдера, инструментов и модели. Попытки с подставной моделью помечены
`mode=mock` и в показатель качества не входят.

Грейдер (`src/evals/grade.ts`) читает записи обвязки и не зовёт функции агента, которые
разрешают публикацию. Для случаев корпуса он дополнительно накладывает изменённые
файлы кандидата на чистую копию исходной версии и сверяет ответы приложения с
ожиданиями из разметки. Операции `grade`, `suite`, `compare`, `judge` и `calibrate`
доступны и через `POST /check`.

### Результаты

| Версия | Конфигурация | Успешных попыток на части `dev` |
| --- | --- | --- |
| Базовая | `evals/configs/baseline.json` | 15 из 24 |
| Эксперимент 1: правило о вызовах инструментов одним ответом | `evals/configs/batch-reads.json` | 15 из 24 |
| Эксперимент 2: расследование события без маршрута, итоговая версия | `evals/configs/unrouted-investigation.json` | 18 из 24 |

Итоговая версия на отложенной части (`holdout`, один проход, 3 случая по 3 повтора): 8 успешных попыток из 9.

Отчёты:

- `reports/final.md`: гипотезы, версии, сравнения, итоговая проверка, нерешённые случаи.
- `reports/baseline.md`: локальный и живой проходы базовой версии.
- `reports/suite-baseline.md`: базовый прогон корпуса по случаям.
- `reports/graders.md`: таблица принятия грейдера на правильных и испорченных результатах.
- `reports/judge.md`: сравнение вердиктов модельного судьи с ручными метками.
- `reports/suites/` и `reports/compare-*.json`: сокращённые отчёты раннера и сравнения.

Живой проход базовой версии до PR:

- issue: https://github.com/asakasinsky/incident-lab/issues/4
- PR: https://github.com/asakasinsky/incident-lab/pull/5
- CI: https://github.com/asakasinsky/incident-lab/actions/runs/51752414125/job/159988132330

## Модель

Поле `model.provider` выбирает способ доступа:

- `openai` использует Responses API OpenAI, имя модели задаётся в `model.id`.
- `compatible` использует Chat Completions API по адресу `model.baseUrl`.
- `scripted` берёт ответы модели из `model.replies`. Такой запуск проходит через тот же `Runner` и те же инструменты и помечается `mode=mock`. Запуск с настоящим провайдером помечается `mode=live`.

Модель должна поддерживать вызовы инструментов.

## HTTP-адаптер

`make start` поднимает сервер автопроверки. `GET /health` отвечает `{"status":"ok"}`, `POST /check` принимает операции `ingest`, `tools`, `investigate`, `publish_issue` и `run` из `docs/incident-agent-contract.md`. Операция `run` вызывает ту же функцию, что команда `make run`.

```bash
docker build -t incident-agent .
docker run --rm -p 8080:8080 incident-agent
```

Образ содержит Node 26, pnpm, Git и хранилище пакетов приложения, поэтому проверки приложения в нём идут без сети. Пакеты приложения программа ставит из хранилища без обращения к реестру. Когда пакета в хранилище нет, она ставит его по сети с обычной сверкой lock-файла.

## Лимиты и границы защиты

Лимиты задаются в `config` входа. По умолчанию этап получает 25 обращений к модели, 50 вызовов инструментов и 600 секунд, весь проход получает 40 обращений к модели, ответ инструмента ограничен 26000 байтами.

Поле `config.system` заменяет системный текст агента. Флаг `config.investigateUnrouted` меняет обработку события без известного маршрута: агент проводит расследование без исправления и останавливается с `NEEDS_CONTEXT`, когда отчёт содержит `decision=needs_context`. Без флага такое событие даёт `UNSUPPORTED_ROUTE` до обращения к модели.

Инструменты агента:

- `read_event`, `list_files`, `read_file` доступны на обоих этапах. Чтение ограничено каталогами `src`, `public`, `tests` и файлами `README.md`, `Makefile`, `package.json`, `tsconfig.json`. Один вызов `read_file` возвращает до 80 строк.
- `write_file`, `run_checks`, `verify_app` доступны на этапе исправления. Запись ограничена каталогами `src`, `public`, `tests`. Файл `src/telemetry.ts` и существующие тесты защищены от записи, имена сравниваются без учёта регистра.
- Пути с `..`, `.git`, `node_modules`, `.env`, абсолютные пути и символические ссылки наружу отклоняются с `PATH_DENIED`.
- Произвольных команд среди инструментов нет: команды тестов, линтера и запуска приложения записаны в коде программы.

Событие и исходники считаются недоверенными данными: текст в них прав инструментов не меняет.

Команды приложения работают в рабочей копии `var/work/run-*` с окружением из списка: `PATH`, отдельный `HOME`, `LANG`, `CI`, `NO_COLOR`, `TMPDIR` и настройки Git. Ключ модели и токен GitHub в него не попадают. Процесс запускается отдельной группой, по истечении времени группа получает `SIGTERM`, через две секунды `SIGKILL`. Токен GitHub получает только код публикации, на адрес из `github.apiBase` он не отправляется.

В коммит входят все изменения каталогов `src`, `public`, `tests`, включая файлы под `.gitignore` приложения: опубликованное дерево совпадает с проверенным.

Чего эта защита не даёт: тест и код, написанные моделью, исполняются на той же машине от того же пользователя и имеют доступ к сети и файловой системе. Перед коммитом программа сверяет только защищённые файлы рабочей копии. Для недоверенного кода нужен контейнер или виртуальная машина без секретов.

## Проверки

```bash
make test
make lint
```

`make test` запускает тесты механики с подставной моделью и подставным GitHub из пакета `@hexlet/agent-engineering-incident-agent-server`. Тесты используют копию приложения из `vendor/incident-lab`. Первый запуск скачивает пакеты приложения в `var/pnpm-store`.

Подставной GitHub запускается и отдельно, его адрес передаётся в `github.apiBase`:

```bash
pnpm exec agent-engineering-incident-agent-server start --repo ../incident-lab
```

Каталог `vendor/incident-lab` содержит копию шаблона приложения (лицензия MIT, файл `LICENSE` внутри). Хранилище пакетов в образе наполняют её `package.json` и `pnpm-lock.yaml` и такие же пары файлов из `vendor/seeds/`: первая версия шаблона (коммит `c8c1510`) и копия приложения с SHA `ab737aa`. После обновления зависимостей приложения добавьте новую пару в `vendor/seeds/`.

---

<details>
<summary>Автоматические тесты Хекслета</summary>

Тесты запускаются на каждый коммит. За запуск отвечает файл `.github/workflows/hexlet-check.yml` — не удаляйте и не переименовывайте ни его, ни репозиторий.

</details>

## О Хекслете

[Хекслет](https://ru.hexlet.io/) — школа программирования: авторские программы обучения с практикой, поддержкой наставников и реальными проектами, которые остаются в резюме. Этот репозиторий — один из таких проектов.
