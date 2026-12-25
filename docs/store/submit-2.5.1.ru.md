# Обновление Umbra EQ до 2.5.1 в Chrome Web Store

Подготовлено 2026-12-25. Инструкция не подтверждает загрузку пакета, отправку на проверку или одобрение Google.

Это исправляющий выпуск. Название, краткое и подробное описание, скриншоты, разрешения и состав хранимых данных не изменились с 2.5.0, поэтому в карточке меняются только пакет и инструкция для проверяющего. Полные тексты всех полей остаются в [submit-2.5.0.ru.md](submit-2.5.0.ru.md).

## 1. Возьмите пакет

Используйте `umbra-eq-2.5.1.zip` из GitHub Release `v2.5.1`: его собирает и проверяет CI по тегу. Размер и SHA-256 записаны в [validation-2.5.1.md](validation-2.5.1.md#package). Не загружайте архив исходного кода с GitHub.

## 2. Проверьте его вручную

Распакуйте ZIP, откройте `chrome://extensions` → **Режим разработчика** → **Загрузить распакованное** и пройдите сценарий из раздела Pre-submit в [DEPLOY.md](../../DEPLOY.md). Отдельно для 2.5.1:

1. Включите EQ на странице с рекламой или встроенным плеером, дождитесь загрузки рекламы и обновите страницу. EQ должен остаться включённым.
2. Перейдите в этой вкладке на другой сайт. EQ должен выключиться.
3. Убавьте звук системы, затем поднимите громкость в Umbra. У предела индикатор пика должен стать красным; новых искажений по сравнению с 2.5.0 быть не должно.

## 3. Загрузите новую версию

1. Откройте [Developer Dashboard](https://chrome.google.com/webstore/devconsole) → существующий item `plkncppcgglcjdkmcdeajhbfccbnnoee` → **Package / Пакет** → **Upload New Package / Загрузить новый пакет**. Новый item не создавайте.
2. Убедитесь, что dashboard показывает версию 2.5.1 и прежние четыре разрешения: `activeTab`, `tabCapture`, `storage`, `offscreen`.
3. Проверьте, что описания, скриншоты и ответы раздела Privacy practices сохранились.

В поле **Additional instructions / Инструкции для тестирования** (лимит 500 символов) вставьте:

```text
Umbra EQ 2.5.1 needs no account/payment. Chrome 116+. Play public non-DRM audio in a tab, click Umbra's toolbar icon and EQ This Tab. Apply Vocal, move a band and change volume; use Bypass to compare. Reload the page: EQ stays on. Save for this site; check Rules. On another site, start audio and capture, then choose Bass Boost. Verify both tabs sound different. Stop the second tab; the first should continue. Stop all. Browser pages/DRM may not support capture.
```

## 4. Отправьте на проверку

Нажмите **Submit for Review / Отправить на проверку** и выберите автоматическую или ручную публикацию после одобрения. После публикации обновите статус в [PROJECT.md](../../PROJECT.md) и [README.md](README.md).
