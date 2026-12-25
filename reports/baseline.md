# Базовая версия агента

Базовая версия это коммит переноса `b2f16153774562b4388ef33f14b962a1757f8531`: агент
из репозитория первого проекта без изменений поведения. Оба прохода ниже выполнены
25 декабря 2026 года из этого репозитория на этом коммите.

| Что | Значение |
| --- | --- |
| Источник агента | <https://github.com/asakasinsky/agent-engineering-project-453>, SHA `48d6c0f732b3c396f4c9b0b5a4566e4c5a8f3ad5` |
| Приложение | `asakasinsky/incident-lab`, SHA `ab737aa6cbdadb8c180965a906afe8339d780a74` |
| Событие | `b2050552e6544d33aedd9a9e8bacffd4`, маршрут `/api/search`, инцидент `49f826090fbbb527d9218cc6` |
| Модель | `deepseek-v4.1-flash`, `provider=compatible`, адрес `https://opencode.ai/inference/openai/v1` |
| Лимиты | 25 обращений к модели на этап, 50 вызовов инструментов, 40 обращений на проход, 600 секунд |

## Локальный проход без GitHub

Команда: `make run INPUT=var/dry-input.json ARGS="--dry-run"`. Вход содержит
`repository`, `event`, `model`, `config` и `dryRun: true`, поля `github` в нём нет.

| Запись | Значение |
| --- | --- |
| Исход | `DRY_RUN`, `mode=live`, записи `publication` нет |
| Исходная версия | 3 поисковых запроса из 3 с ошибкой, контрольные сценарии проходят |
| Изменённые файлы | `public/api.js`, `tests/search-query-regression.test.ts` |
| Новый тест на исходной версии | упал: 1 упавший тест, 0 ошибок запуска |
| Тесты и линтер кандидата | прошли |
| Проверка поведения коммита `fd813c73ffc6d93333bebe62a24fecb86e098305` | 3 запроса из 3 успешны, контрольные проходят, запуск `verify-c28951bd` |
| Дерево | `e5167586e1a3290baf84f459f347025773ecbefd` |
| Расход | расследование 7 обращений, исправление 12; 146 601 входной и 7 207 выходных токенов, $0,0063; 191 секунда |

Сокращённая запись прохода лежит в `evals/graders/dry-run.json`.

## Живой проход с публикацией

Команда: `make run INPUT=var/live-input.json ARGS="--phase repair"`. Проход нашёл
прежние issue и PR этого инцидента по ключу и ветке, новых не создал и добавил в ветку
один коммит.

| Запись | Значение |
| --- | --- |
| Исход | `PR_OPENED`, `ciStatus=success` |
| Issue | <https://github.com/asakasinsky/incident-lab/issues/4> |
| PR | <https://github.com/asakasinsky/incident-lab/pull/5> |
| CI опубликованного коммита | <https://github.com/asakasinsky/incident-lab/actions/runs/51752414125/job/159988132330> |
| Локальный коммит | `d51be420cc6481e5131bcb4c97c3ecbae695e011` |
| Опубликованный коммит | `1cfc81ea2f1045ff7840a9fe24186dfc26c45f28` |
| Дерево обоих коммитов | `a6198a212c68ebfbf0dcdfd7ce486f3e51cfc14a` |
| Расход | $0,0060; 221 секунда вместе с ожиданием CI |

Сокращённая запись прохода лежит в `evals/graders/live-run.json`.

Результат CI покрывает проверку `check`. Проверка `lint` в копии приложения не
стартует: GitHub ограничивает событие `pull_request_target` в публичных репозиториях.
Поэтому во входе задано `github.checks: ["check"]`.
