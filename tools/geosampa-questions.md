# GeoSampa — blocking questions

**Send on day 1.** Question 1 blocks publishing anything derived from GeoSampa. Question 2 decides
whether the LiDAR tier can ever be automated. Nothing here blocks local development.

**To:** GeoSampa / SMUL–Geoinfo, Prefeitura de São Paulo (via the GeoSampa contact form)
**Cc:** PRODAM service desk `centraldeservicos@prodam.sp.gov.br` for question 2 (they own the WAF)

---

Prezados,

Estou desenvolvendo uma ferramenta de código aberto (licença MIT), sem fins comerciais, para simular
alagamentos causados por chuvas extremas em São Paulo, usando um modelo hidrodinâmico 2D sobre o
modelo digital de terreno da cidade. O projeto é educacional e exploratório — não é um mapa de risco
e não fornece resultados por endereço ou por imóvel.

Tenho quatro dúvidas:

**1. Licença de uso e redistribuição.** Os metadados do MDT/MDS informam acesso `semRestricoes`, mas
que o uso é "regido por termos formais de licenciamento", sem nomeá-los. Quais são esses termos?
Especificamente: **posso publicar produtos derivados** (por exemplo, um raster de elevação reamostrado
e recortado para um bairro) em um repositório público, com a devida atribuição à Prefeitura de
São Paulo / GeoSampa?

**2. Download automatizado do LiDAR.** Requisições ao endpoint
`download.geosampa.prefeitura.sp.gov.br/PaginasPublicas/downloadArquivo.aspx` retornam a página
"Requisição Bloqueada" da PRODAM, mesmo com User-Agent de navegador. Existe uma forma autorizada de
baixar múltiplas quadrículas de forma programática (uma API, um endpoint em lote, ou uma liberação
para uso de pesquisa)? Ou o download via navegador é o caminho previsto?

**3. Produto raster.** O GeoSampa disponibiliza o MDT como **raster** de 0,50 m, ou apenas as nuvens
de pontos LAZ? Estou preparando o pipeline assumindo LAZ e gerando o raster localmente.

**4. Rede de Drenagem.** A camada `geoportal:drenagem` (WFS) traz geometria de eixo e tipo de curso,
mas não parece conter **diâmetros nem cotas de fundo (inverts)**. Isso está correto? Essa informação
existe em alguma outra camada ou base? A resposta determina se um acoplamento 1D–2D com a rede de
microdrenagem é possível, ou se devo permanecer com um termo de sumidouro com capacidade limitada.

Aproveito para registrar que a API WFS
(`wfs.geosampa.prefeitura.sp.gov.br/geoserver/geoportal/wfs`) funciona muito bem — as camadas
`mancha_inundacao_*`, `reservatorio_amortecimento`, `drenagem` e
`quadricula_folha_mdt_mds_2020` foram todas acessadas sem dificuldade e são extremamente úteis.

Atenciosamente,
<nome>
<projeto / URL>

---

## Why each answer matters

| Q | Gates | If unanswered |
|---|---|---|
| 1 — licence | Publishing bundles, and committing any GeoSampa-derived fixture | **Commit nothing GeoSampa-derived.** Local development is unaffected; the committed dev fixture uses ANADEM instead |
| 2 — WAF | Whether `csim fetch --dataset geosampa` can exist at all | Manual browser download into a local mirror, which is what M1b assumes anyway. Not a blocker |
| 3 — raster vs LAZ | One day of pipeline work either way | Plan for LAZ (`laspy` + `lazrs`). Two community repos exist solely to grid it, which is strong evidence |
| 4 — diameters/inverts | Whether 1D–2D coupling is ever possible | Assume no. WFS inspection on 2026-07-25 showed no such attributes. See ADR 0010 |

**Not a blocker, despite planning treating it as one:** the vertical datum of the 2017 MDT. Only
relative elevation within a tile matters for pluvial routing, and ADR 0003 keeps absolute elevation
out of solver arithmetic entirely. It gates multi-source mosaics and the coastal milestone only.
