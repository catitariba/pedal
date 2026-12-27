# Pedal

App web pessoal para pedalar com o iPhone no guidão: segue rotas GPX, mede a velocidade, avisa por voz quando você sai da rota e grava o percurso.

## Instalar no iPhone

1. Abra o endereço do app no Safari.
2. Toque em Compartilhar e em "Adicionar à Tela de Início".
3. Abra pelo ícone e permita a localização, com "Localização Precisa" ligada.

Use sempre pelo ícone: o Safari e o app instalado guardam os dados em lugares separados.

## Testar em casa

Acrescente `?sim=1` ao endereço para simular uma pedalada, ou `?sim=10` para dez vezes mais rápido. A simulação usa um banco de dados separado.

## Limites

- Grava só com o app aberto e a tela ligada. Se você trocar de app, a gravação para até você voltar.
- Interrupções de até 60 segundos são ligadas em linha reta; as maiores ficam fora do percurso.
- O mapa precisa de internet. Sem ela, a rota, a voz e a gravação continuam sobre um fundo liso.

## Privacidade

Rotas e percursos ficam só no iPhone. O servidor de mapas (OpenFreeMap) recebe os pedidos das áreas que aparecem na tela.

## Créditos

Mapa: OpenFreeMap, OpenMapTiles e dados do OpenStreetMap. Biblioteca: MapLibre GL JS. Fonte: Barlow (SIL Open Font License).
