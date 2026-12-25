# Une pompe de plus

Le duel de pompes 2027 entre deux amis : une pompe le jour 1, 365 le jour 365. Le premier qui rate un jour porte pendant une semaine le maillot choisi par l'autre.

## Lancer en local

    DUEL_CODE=un-code-assez-long npm start

Puis ouvrir http://localhost:3000. Node 22 suffit, il n'y a aucune dépendance à installer.

## Héberger sur Render

New > Blueprint, choisir ce dépôt, puis saisir `DUEL_CODE` (8 caractères minimum) : c'est le code que les deux joueurs tapent à leur première visite.

Les scores et les vidéos sont sur le disque persistant (`/var/data`). Sans ce disque, tout serait perdu à chaque redémarrage. Quand les vidéos dépassent `MAX_VIDEOS_MB` (850 par défaut), les plus anciennes sont supprimées ; les scores restent.
