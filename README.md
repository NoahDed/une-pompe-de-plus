# Une pompe de plus

Le duel de pompes 2027 entre deux amis : une pompe le jour 1, 365 le jour 365. Le premier qui rate un jour porte pendant une semaine le maillot choisi par l'autre.

## Lancer en local

    npm install
    DATABASE_URL=postgresql://... DUEL_CODE=un-code-assez-long npm start

Puis ouvrir http://localhost:3000 (Node 22 et une base Postgres).

## Héberger gratuitement (Render + Neon)

1. Créer un projet sur Neon et copier son adresse de connexion (`postgresql://...`).
2. Sur Render, New > Blueprint, choisir ce dépôt, puis saisir `DATABASE_URL` et `DUEL_CODE` (8 caractères minimum), le code que les deux joueurs tapent à leur première visite.

Ne jamais écrire ces deux valeurs dans le dépôt. Quand les vidéos dépassent `MAX_VIDEOS_MB` (500 par défaut), les plus anciennes sont supprimées ; les scores restent.
