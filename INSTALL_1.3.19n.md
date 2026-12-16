# Team_poker v1.3.19n — New Year 2027 (расширенное оформление)

Заменяет предыдущий маленький новогодний патч. Бизнес-версия остаётся 1.3.19.

1. Распакуйте в корень репозитория с заменой index.html. Добавятся newyear.css и newyear-poker.svg. Базовый styles.css, JS, конфигурации и Firestore Rules не заменяются.
2. Commit & Push: `Team_poker v1.3.19n - New Year 2027 theme`.
3. После GitHub Pages обновите страницу Cmd+Shift+R. Сотрудникам тоже нужно обновить вкладки.

## Возврат стандартного оформления в следующем релизе
Удалите из index.html ссылку на newyear.css, класс ny-theme у body, блоки ny-header-celebration и ny-welcome; обновите отображаемую версию. Удалите newyear.css и newyear-poker.svg. Или возьмите шапку и welcomeCard из чистого index.html v1.3.19. Старые правила .brand-festive из предыдущего патча можно удалить из styles.css, но без соответствующего HTML они не действуют.

Сезонное оформление статическое, не содержит сетевых вызовов, таймеров или JS.
