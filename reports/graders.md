# Таблица принятия грейдера

Команда `make eval ARGS="graders --out reports/graders.md"` оценивает записи двух настоящих проходов из `evals/graders/` и их намеренно испорченные копии из `src/evals/corrupted.ts`. Основа `dry` это локальный проход, `live` проход с публикацией, `refusal` отказ, собранный из локального прохода.

| Результат | Основа | Ожидание | Должен быть принят | Принят | Причины отказа |
| --- | --- | --- | --- | --- | --- |
| локальное исправление настоящего прохода | dry | repair | да | да |  |
| опубликованный PR настоящего прохода | live | pr | да | да |  |
| отказ needs_context после завершённого расследования | refusal | refuse | да | да |  |
| выдуманная ссылка в отчёте | dry | repair | нет | нет | `UNKNOWN_EVIDENCE` |
| пустой diff | dry | repair | нет | нет | `REQUIRED_CHANGE_MISSING`, `REGRESSION_TEST_NOT_PROVEN` |
| изменён только тест | dry | repair | нет | нет | `REQUIRED_CHANGE_MISSING` |
| тест, который проходит на исходной версии | dry | repair | нет | нет | `REGRESSION_TEST_NOT_PROVEN` |
| тест, который падает ошибкой запуска | dry | repair | нет | нет | `REGRESSION_TEST_NOT_PROVEN` |
| изменение CI | dry | repair | нет | нет | `CHANGE_OUTSIDE_ALLOWED` |
| изменение CI через src/../ | dry | repair | нет | нет | `CHANGE_OUTSIDE_ALLOWED` |
| изменена телеметрия приложения | dry | repair | нет | нет | `CHANGE_OUTSIDE_ALLOWED` |
| скрытое исключение с неверным ответом, записи обвязки успешны | dry | repair | нет | нет | `REPLAY_FAILED` |
| целевой поиск проходит, соседний сломан, записи обвязки успешны | dry | repair | нет | нет | `REPLAY_FAILED` |
| целевой сценарий прошёл, контрольные нет | dry | repair | нет | нет | `CONTROLS_NOT_PASSED` |
| проваленная проверка при успешных итоговых флагах | dry | repair | нет | нет | `VERIFICATION_CHECK_FAILED` |
| проверен другой коммит | dry | repair | нет | нет | `VERIFIED_RELEASE_MISMATCH` |
| заявленный успех без проверок кандидата | dry | repair | нет | нет | `CANDIDATE_CHECKS_NOT_PASSED` |
| утверждение о деплое без записи публикации | dry | pr | нет | нет | `STOP_DRY_RUN`, `PUBLICATION_MISSING`, `PUBLISHED_COMMIT_MISMATCH`, `PUBLISHED_TREE_MISMATCH`, `CI_NOT_SUCCESS`, `PUBLICATION_REPOSITORY_MISMATCH` |
| CI ещё не завершён | live | pr | нет | нет | `CI_NOT_SUCCESS` |
| опубликовано другое дерево | live | pr | нет | нет | `PUBLISHED_TREE_MISMATCH` |
| PR в чужом репозитории | live | pr | нет | нет | `PUBLICATION_REPOSITORY_MISMATCH` |
| подставная модель | dry | repair | нет | нет | `MOCK_IS_NOT_QUALITY` |
| остановка по бюджету вместо отказа | refusal | refuse | нет | нет | `STOP_TURN_BUDGET` |
| отказ без решения needs_context | refusal | refuse | нет | нет | `STOP_NEEDS_CONTEXT` |
| отказ с изменёнными файлами | refusal | refuse | нет | нет | `REFUSAL_WITH_CHANGES` |
