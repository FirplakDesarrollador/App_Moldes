// PV_MOLDES V2.4 - HISTORICAL DATA MIGRATION
import { createClient } from '@/lib/supabase'
import dayjs from 'dayjs'
import isBetween from 'dayjs/plugin/isBetween'
import isSameOrBefore from 'dayjs/plugin/isSameOrBefore'

dayjs.extend(isBetween)
dayjs.extend(isSameOrBefore)

/**
 * Supabase returns at most a fixed number of rows per request (10.000 in this
 * project), silently truncating larger results. The historical table is far
 * bigger, so read every matching row in id-ordered pages.
 */
const HIST_PAGE_SIZE = 1000
const HIST_CONCURRENCY = 8

async function fetchAllHistorical(
    columns: string,
    applyFilters: (q: any) => any,
): Promise<any[]> {
    const supabase = createClient()
    const { count, error } = await applyFilters(
        supabase.from('base_datos_historico_moldes').select('id', { count: 'exact', head: true })
    )
    if (error) throw error
    const pages = Math.ceil((count || 0) / HIST_PAGE_SIZE)
    const rows: any[] = []
    for (let first = 0; first < pages; first += HIST_CONCURRENCY) {
        const batch = Array.from({ length: Math.min(HIST_CONCURRENCY, pages - first) }, (_, i) => {
            const from = (first + i) * HIST_PAGE_SIZE
            return applyFilters(supabase.from('base_datos_historico_moldes').select(columns))
                .order('id', { ascending: true })
                .range(from, from + HIST_PAGE_SIZE - 1)
        })
        for (const { data, error: pageError } of await Promise.all(batch)) {
            if (pageError) throw pageError
            rows.push(...(data || []))
        }
    }
    return rows
}

const ACTIVE_STATES = [
    'En reparación',
    'En reparacion',
    'EN REPARACION',
    'En espera - Produccion',
    'En espera - Producción',
    'En espera produccion',
    'EN ESPERA - PRODUCCION',
    'En espera - Moldes',
    'En espera - reparación',
    'En espera moldes',
    'EN ESPERA - MOLDES',
]

// ── Historical Record Structure ──────────────────────────────────────────────
export interface HistoricalMoldRaw {
    id: number
    titulo: string | null
    codigo_molde: string | null
    fecha_entrada: string | null
    fecha_esperada: string | null
    fecha_entrega: string | null
    estado: string | null
    defectos_a_reparar: string | null
    tipo_de_reparacion: string | null
    tipo: string | null
    responsable: string | null
    created?: string
    repair_event_id?: string | null
    [key: string]: any // Permite acceder a columnas con espacios de Supabase
}

// ── Normalised row for the UI ─────────────────────────────────────────────────
export interface MoldIndicatorRow {
    id: number
    serial: string
    nombre_articulo: string
    fecha_esperada: string | null
    fecha_entrega: string | null
    fecha_entrada: string | null
    estado: string
    tipo_de_reparacion: string
    tipo: string
    defectos: string
    responsable: string
}

// ── IndicatorStats ────────────────────────────────────────────────────────────
export interface IndicatorStats {
    comprometidos: MoldIndicatorRow[]
    entregados: MoldIndicatorRow[]
    detalles: MoldIndicatorRow[]
    totalComprometidas: number
    totalEntregadasATiempo: number
    totalPendientes: number
    nivelServicio: number
    desglosePorCategoria: Record<string, number>
}

// ── Reparación Rápida KPI result ─────────────────────────────────────────────
export interface RapidaKPIResult {
    totalMoldesReparados: number
    countMS: number
    countFV: number
    countDesmanchadoMS: number
    countDesmanchadoFV: number
    countDesmanchado: number
    moldesEsperados: number
    moldesEntregados: number
    metaTotal: number
    metaPorPersona: number
    totalOperarios: number
    numDays: number
    productividad: number
    nivelServicio: number
    productividadHH: number
    reparados: any[]
    esperadosList: any[]
    entregadosList: any[]
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Deduplication Logic:
 * Groups records by (codigo_molde + fecha_entrada + tipo_de_reparacion + defectos_a_reparar).
 * For each group, only the record with the highest ID (most recent edit) is kept.
 */
function deduplicateHistoricalRecords(records: HistoricalMoldRaw[]): HistoricalMoldRaw[] {
    const eventGroups: Record<string, HistoricalMoldRaw> = {}

    records.forEach(r => {
        const norm = (s: string | null) => (s || '').trim().toUpperCase().replace(/,+$/, '').trim()

        const codigo = r.codigo_molde || r['CODIGO MOLDE'] || '';
        const fecha = r.fecha_entrada || r['FECHA ENTRADA'] || '';

        // Clave por (codigo + fecha_entrada). Se excluye el tipo para evitar que
        // variaciones menores en el nombre del tipo generen duplicados donde el
        // registro "En reparacion" y el registro "Entregado" del mismo evento
        // tengan claves distintas y el "En reparacion" gane en los indicadores.
        const key = `${norm(codigo)}|${fecha}`

        if (!eventGroups[key]) {
            eventGroups[key] = r
            return
        }

        const existing = eventGroups[key]
        const rEntregado = !!r.fecha_entrega
        const existingEntregado = !!existing.fecha_entrega

        // Prioridad 1: preferir el registro con fecha_entrega (molde ya entregado)
        // Prioridad 2: mismo status → conservar el de mayor ID (edición más reciente)
        if (rEntregado && !existingEntregado) {
            eventGroups[key] = r
        } else if (rEntregado === existingEntregado && r.id > existing.id) {
            eventGroups[key] = r
        }
    })

    return Object.values(eventGroups)
}

function mapHistoricalRow(m: HistoricalMoldRaw): MoldIndicatorRow {
    return {
        id:               m.id,
        serial:           m.codigo_molde         || '',
        nombre_articulo:  m.titulo               || '',
        fecha_esperada:   m.fecha_esperada       ?? null,
        fecha_entrega:    m.fecha_entrega        ?? null,
        fecha_entrada:    m.fecha_entrada        ?? null,
        estado:           m.estado               || 'PROCESO',
        tipo_de_reparacion: m.tipo_de_reparacion || '',
        tipo:             m.tipo                 || '',
        defectos:         m.defectos_a_reparar   || '',
        responsable:      m.responsable          || '',
    }
}

function calcCategoryBreakdown(rows: MoldIndicatorRow[]): Record<string, number> {
    const cats: Record<string, number> = {
        REPARACION_RAPIDA: 0, REPARACION_ESPECIAL: 0,
        MOLDE_NUEVO: 0,       MODELO_NUEVO: 0,
    }
    rows.forEach(r => {
        const tr  = (r.tipo_de_reparacion || '').toUpperCase()
        const tip = (r.tipo               || '').toUpperCase()
        if (tip === 'MOLDE NUEVO')                               cats.MOLDE_NUEVO++
        else if (tr.includes('MODELO'))                          cats.MODELO_NUEVO++
        else if (tr.includes('RAPIDA') || tr.includes('RÁPIDA')) cats.REPARACION_RAPIDA++
        else if (tr.includes('ESPECIAL'))                        cats.REPARACION_ESPECIAL++
    })
    return cats
}

export function getDatesInRange(start: string, end: string): string[] {
    const dates: string[] = []
    const cur = new Date(start + 'T00:00:00')
    const endD = new Date(end + 'T00:00:00')
    while (cur <= endD) {
        dates.push(cur.toISOString().split('T')[0])
        cur.setDate(cur.getDate() + 1)
    }
    return dates
}

function classifyDefecto(defectos: string | null, tipoRep?: string | null): { desmanchado: boolean, brillado: boolean } {
    const d = (defectos || '').toLowerCase()
    const t = (tipoRep || '').toLowerCase()
    return {
        desmanchado: d.includes('desmanch') || t.includes('desmanch'),
        brillado: /\bbrillado\b/i.test(d) || /\bbrillado\b/i.test(t),
    }
}

// ── Service ───────────────────────────────────────────────────────────────────
export interface IndisponibilidadResult {
    promedioDiasFuera: number
    totalMoldes: number
    enReparacionActual: number
    indice: number
    /** Días del período evaluado (inicio → min(fin, hoy)): denominador del índice. */
    diasPeriodo: number
}

export interface IndisponibilidadRow extends IndisponibilidadResult {
    referencia: string
}

const DAY_MS = 86400000
const toDay = (iso: string) => Math.round(new Date(iso + 'T00:00:00Z').getTime() / DAY_MS)

/** Período evaluado en días absolutos; los días posteriores a hoy aún no pueden contarse. */
function periodoIndisponibilidad(dateRange: { start: string; end: string }, today: string) {
    const start = toDay(dateRange.start)
    const end = Math.min(toDay(dateRange.end), toDay(today))
    return { start, end, dias: Math.max(0, end - start + 1) }
}

/**
 * Días-calendario distintos que un molde estuvo fuera dentro del período.
 * - Eventos deduplicados por fecha_entrada (gana el registro de mayor id).
 * - "En reparación"/"En espera": desde entrada hasta entrega, o hasta hoy si no se ha cerrado.
 * - "Entregado" con fecha de entrega: desde entrada hasta entrega.
 * Los intervalos se unen, así un mismo día nunca se cuenta dos veces.
 */
function diasFueraMolde(events: any[], periodo: { start: number; end: number }, today: string) {
    const intervals: [number, number][] = []
    for (const r of events) {
        if (!r.fecha_entrada) continue
        const estado = (r.estado || '').toLowerCase()
        const abierto = estado.includes('reparacion') || estado.includes('reparación') || estado.includes('espera')
        const entregado = estado.includes('entregado') && !!r.fecha_entrega
        if (!abierto && !entregado) continue
        const from = Math.max(toDay(r.fecha_entrada), periodo.start)
        const to = Math.min(toDay(r.fecha_entrega || today), periodo.end)
        if (to >= from) intervals.push([from, to])
    }
    intervals.sort((a, b) => a[0] - b[0])
    let dias = 0
    let current: [number, number] | null = null
    for (const [s, e] of intervals) {
        if (!current || s > current[1] + 1) {
            if (current) dias += current[1] - current[0] + 1
            current = [s, e]
        } else if (e > current[1]) current[1] = e
    }
    if (current) dias += current[1] - current[0] + 1
    return dias
}

/** Deduplica por (codigo_molde | fecha_entrada) conservando el mayor id y agrupa por serial. */
function eventosPorSerial(histRaw: any[]) {
    const eventMap: Record<string, any> = {}
    for (const r of histRaw) {
        const key = `${(r.codigo_molde || '').trim().toUpperCase()}|${r.fecha_entrada}`
        if (!eventMap[key] || r.id > eventMap[key].id) eventMap[key] = r
    }
    const bySerial: Record<string, any[]> = {}
    for (const r of Object.values(eventMap)) {
        const serial = (r.codigo_molde || '').trim().toUpperCase()
        ;(bySerial[serial] ||= []).push(r)
    }
    return bySerial
}

export const indicatorsService = {
    /** Devuelve un mapa DESCRIPCIÓN (nombre_articulo) → Número de Artículo SAP (ItemCode). */
    async getSapItemCodeMap(): Promise<Record<string, string>> {
        try {
            const res = await fetch('/api/sap-items')
            const data = await res.json()
            if (!res.ok || !data.success) return {}
            const map: Record<string, string> = {}
            for (const item of (data.items || [])) {
                const desc = (item.ItemDescription || '').trim().toUpperCase()
                if (desc && !map[desc]) map[desc] = item.ItemCode
            }
            return map
        } catch (e) {
            console.error('Error fetching SAP item code map:', e)
            return {}
        }
    },

    /** Devuelve los nombres únicos de referencias de moldes (para el selector). */
    async getReferencias(): Promise<string[]> {
        const supabase = createClient()
        const { data } = await supabase
            .from('moldes')
            .select('nombre_articulo')
            .neq('estado', 'Destruido')
            .order('nombre_articulo', { ascending: true })
        const unique = Array.from(new Set((data || []).map((r: any) => (r.nombre_articulo || '').trim()).filter(Boolean)))
        return unique
    },

    /**
     * Calcula el índice de indisponibilidad para una referencia de molde.
     *
     * Promedio días fuera = Σ(días-calendario distintos fuera dentro del período por molde) / cantidad moldes no destruidos
     * Índice               = promedio días fuera / días del período (hasta hoy) × 100  → máximo 100%
     */
    async getIndisponibilidadByRef(
        nombreArticulo: string,
        dateRange: { start: string; end: string }
    ): Promise<IndisponibilidadResult> {
        const supabase = createClient()
        const today = dayjs().format('YYYY-MM-DD')
        const periodo = periodoIndisponibilidad(dateRange, today)

        // 1. Moldes de la referencia no destruidos
        const { data: moldMaster } = await supabase
            .from('moldes')
            .select('serial, estado')
            .ilike('nombre_articulo', nombreArticulo)

        const noDestruidos = (moldMaster || []).filter(
            (m: any) => !(m.estado || '').toLowerCase().includes('destruido')
        )
        const totalMoldes = noDestruidos.length
        if (totalMoldes === 0) {
            return { promedioDiasFuera: 0, totalMoldes: 0, enReparacionActual: 0, indice: 0, diasPeriodo: periodo.dias }
        }
        const seriales = noDestruidos.map((m: any) => (m.serial || '').trim())

        // 2. Registros activos en BD_moldes para esta referencia
        const { data: bdActivos } = await supabase
            .from('BD_moldes')
            .select('"CODIGO MOLDE", "FECHA ENTRADA", ESTADO')
            .in('"CODIGO MOLDE"', seriales)
        const enReparacionActual = (bdActivos || []).filter((r: any) =>
            (r['ESTADO'] || '').toLowerCase().includes('reparacion') ||
            (r['ESTADO'] || '').toLowerCase().includes('espera')
        ).length

        // 3. Registros históricos: un registro por evento de reparación (deduplicado por codigo_molde + fecha_entrada)
        const histRaw = await fetchAllHistorical(
            'codigo_molde, fecha_entrada, fecha_entrega, estado, id',
            q => q.in('codigo_molde', seriales).lte('fecha_entrada', dateRange.end),
        )

        // 4. Días-calendario fuera por molde dentro del período (sin contar días repetidos)
        const eventsBySerial = eventosPorSerial(histRaw)
        let totalDiasFuera = 0
        for (const serial of seriales) {
            totalDiasFuera += diasFueraMolde(eventsBySerial[serial.toUpperCase()] || [], periodo, today)
        }

        // 5. Denominador: días del período evaluado
        const promedioDiasFuera = totalDiasFuera / totalMoldes
        const indice = periodo.dias > 0 ? (promedioDiasFuera / periodo.dias) * 100 : 0

        return { promedioDiasFuera, totalMoldes, enReparacionActual, indice, diasPeriodo: periodo.dias }
    },

    /**
     * Calcula el índice de indisponibilidad para TODAS las referencias en 3 queries.
     * Devuelve solo las que tienen indice > 0, ordenadas de mayor a menor.
     */
    async getAllIndisponibilidad(
        dateRange: { start: string; end: string }
    ): Promise<IndisponibilidadRow[]> {
        const supabase = createClient()
        const today = dayjs().format('YYYY-MM-DD')
        const periodo = periodoIndisponibilidad(dateRange, today)

        // 1. Todos los moldes no destruidos agrupados por referencia
        const { data: allMoldes } = await supabase
            .from('moldes')
            .select('serial, nombre_articulo, estado')

        const refMap: Record<string, string[]> = {}
        for (const m of (allMoldes || [])) {
            const ref = (m.nombre_articulo || '').trim()
            if (!ref || (m.estado || '').toLowerCase().includes('destruido')) continue
            if (!refMap[ref]) refMap[ref] = []
            refMap[ref].push((m.serial || '').trim())
        }

        // 2. Reparaciones activas actuales en BD_moldes
        const { data: bdActivos } = await supabase
            .from('BD_moldes')
            .select('"CODIGO MOLDE", ESTADO')

        const activosSet = new Set<string>()
        for (const r of (bdActivos || [])) {
            const estado = (r['ESTADO'] || '').toLowerCase()
            if (estado.includes('reparacion') || estado.includes('espera')) {
                activosSet.add((r['CODIGO MOLDE'] || '').trim().toUpperCase())
            }
        }

        // 3. Histórico: eventos que empezaron antes del fin del rango
        const histRaw = await fetchAllHistorical(
            'codigo_molde, fecha_entrada, fecha_entrega, estado, id',
            q => q.lte('fecha_entrada', dateRange.end),
        )

        const eventsBySerial = eventosPorSerial(histRaw)

        const results: IndisponibilidadRow[] = []

        for (const [ref, serials] of Object.entries(refMap)) {
            const totalMoldes = serials.length
            if (totalMoldes === 0) continue

            let enReparacionActual = 0
            let totalDiasFuera = 0

            for (const serial of serials) {
                const serialUpper = serial.toUpperCase()
                if (activosSet.has(serialUpper)) enReparacionActual++
                totalDiasFuera += diasFueraMolde(eventsBySerial[serialUpper] || [], periodo, today)
            }

            const promedioDiasFuera = totalDiasFuera / totalMoldes
            const indice = periodo.dias > 0 ? (promedioDiasFuera / periodo.dias) * 100 : 0

            if (indice > 0) {
                results.push({ referencia: ref, promedioDiasFuera, totalMoldes, enReparacionActual, indice, diasPeriodo: periodo.dias })
            }
        }

        return results.sort((a, b) => b.indice - a.indice)
    },

    /**
     * MIGRATED TO base_datos_historico_moldes
     */
    async getKPIs(dateRange: { start: string; end: string }): Promise<IndicatorStats & { atrasadosActuales: MoldIndicatorRow[] }> {
        const supabase = createClient()

        // 1. Fetch data from historical table
        // We fetch a slightly broader range to ensure we don't miss transitions, but deduplication handles it
        const { data: allHistorical, error } = await supabase
            .from('base_datos_historico_moldes')
            .select('*')
            .or(`fecha_esperada.gte.${dateRange.start},fecha_entrega.gte.${dateRange.start}`)

        if (error) {
            console.error('[Indicators/General] Error fetching historical:', error)
            throw error
        }

        const deduplicated = deduplicateHistoricalRecords((allHistorical || []) as HistoricalMoldRaw[])

        // A. Comprometidos: FECHA ESPERADA in range
        const comprometidosRaw = deduplicated.filter(r => 
            r.fecha_esperada && r.fecha_esperada >= dateRange.start && r.fecha_esperada <= dateRange.end
        )

        // B. Entregados: FECHA ENTREGA in range, o DESTRUIDO (usa fecha_entrega si existe, sino fecha_esperada)
        const isResuelto = (r: HistoricalMoldRaw) => {
            const estado = (r.estado || '').toLowerCase()
            const isDestruido = estado.includes('destruido')
            const fechaRef = r.fecha_entrega || (isDestruido ? r.fecha_esperada : null)
            return fechaRef && fechaRef >= dateRange.start && fechaRef <= dateRange.end
        }
        const entregadosRaw = deduplicated.filter(isResuelto)

        // C. Atrasados a la fecha de revisión (hoy), sin importar el rango analizado.
        //    Se toman del estado ACTUAL en BD_moldes: el histórico guarda muchas fotos
        //    viejas "En reparacion" de eventos que luego se entregaron, así que no sirve
        //    para saber qué sigue abierto. Atrasado = activo (reparación / espera),
        //    con fecha esperada anterior a hoy y sin fecha de entrega.
        const today = dayjs().format('YYYY-MM-DD')
        const { data: bdActual, error: bdError } = await supabase
            .from('BD_moldes')
            .select('id, "Título", "CODIGO MOLDE", "DEFECTOS A REPARAR", "FECHA ENTRADA", "FECHA ESPERADA", "FECHA ENTREGA", ESTADO, Responsable, "Tipo de reparacion", Tipo')
            .lt('FECHA ESPERADA', today)
            .is('FECHA ENTREGA', null)

        if (bdError) {
            console.error('[Indicators/General] Error fetching BD_moldes atrasados:', bdError)
            throw bdError
        }

        const atrasadosActuales: MoldIndicatorRow[] = (bdActual || [])
            .filter((r: any) => {
                const estado = (r.ESTADO || '').toLowerCase()
                return (estado.includes('reparac') || estado.includes('espera')) && !estado.includes('destruido')
            })
            .map((r: any) => ({
                id:                 Number(r.id),
                serial:             (r['CODIGO MOLDE'] || '').trim(),
                nombre_articulo:    r['Título'] || '',
                fecha_esperada:     r['FECHA ESPERADA'] ? String(r['FECHA ESPERADA']).slice(0, 10) : null,
                fecha_entrega:      null,
                fecha_entrada:      r['FECHA ENTRADA'] ? String(r['FECHA ENTRADA']).slice(0, 10) : null,
                estado:             r.ESTADO || 'PROCESO',
                tipo_de_reparacion: r['Tipo de reparacion'] || '',
                tipo:               r.Tipo || '',
                defectos:           r['DEFECTOS A REPARAR'] || '',
                responsable:        r.Responsable || '',
            }))

        const comprometidos = comprometidosRaw.map(mapHistoricalRow)
        const entregados = entregadosRaw.map(mapHistoricalRow)

        // Unificar para la lista de detalles: Comprometidos + Entregados fuera de fecha esperada
        const todosMap: Record<string, MoldIndicatorRow> = {}
        comprometidos.forEach(r => { todosMap[r.id] = r })
        entregados.forEach(r => { todosMap[r.id] = r })
        const detallesUnificados = Object.values(todosMap).sort((a,b) => 
            (a.fecha_esperada || '').localeCompare(b.fecha_esperada || '')
        )

        const totalComprometidas = comprometidos.length
        const totalEntregadasATiempo = entregados.filter(e => {
            // Solo cuenta como "A tiempo" si se entregó en el rango Y estaba comprometida
            return comprometidos.some(c => c.id === e.id)
        }).length
        
        const totalPendientes = comprometidos.filter(r => {
            const isDestruido = (r.estado || '').toLowerCase().includes('destruido')
            return !r.fecha_entrega && !isDestruido
        }).length
        const nivelServicio = totalComprometidas > 0
            ? (totalEntregadasATiempo / totalComprometidas) * 100
            : 0

        return {
            comprometidos,
            entregados,
            atrasadosActuales,
            detalles: detallesUnificados,
            totalComprometidas,
            totalEntregadasATiempo,
            totalPendientes,
            nivelServicio,
            desglosePorCategoria: calcCategoryBreakdown(detallesUnificados),
        }
    },

    /**
     * MIGRATED TO base_datos_historico_moldes
     */
    async getRapidaKPIs(
        dateRange: { start: string; end: string },
        operariosPorDia: Record<string, number>
    ): Promise<RapidaKPIResult> {
        const supabase = createClient()

        const totalOperarios = Object.values(operariosPorDia).reduce((a, b) => a + b, 0)
        const numDays   = getDatesInRange(dateRange.start, dateRange.end).length
        const metaTotal = 24 * numDays
        const metaPorPersona = 3.4

        // 1. Fetch from Historical with strict Date and Type filters
        const { data: rawHistory, error: errRapida } = await supabase
            .from('base_datos_historico_moldes')
            .select('*')
            .or(`tipo_de_reparacion.ilike.%rapida%,tipo_de_reparacion.ilike.%rápida%,tipo_de_reparacion.ilike.%desmanch%,tipo_de_reparacion.ilike.%brill%,defectos_a_reparar.ilike.%rapida%,defectos_a_reparar.ilike.%rápida%,defectos_a_reparar.ilike.%desmanch%,defectos_a_reparar.ilike.%brill%`)
            .or(`and(fecha_entrega.gte.${dateRange.start},fecha_entrega.lte.${dateRange.end}),and(fecha_esperada.gte.${dateRange.start},fecha_esperada.lte.${dateRange.end})`)

        if (errRapida) {
            console.error('[Indicators/Rapida] Error fetching historical:', errRapida.message)
            throw errRapida
        }

        const deduplicated = deduplicateHistoricalRecords((rawHistory || []) as HistoricalMoldRaw[])

        // 2. Load Plant Map (for MS/FV classification)
        const { data: plantaData } = await supabase
            .from('planta_moldes')
            .select('numero_de_serie, planta')
            .limit(5000)

        const normalizeSerial = (s: string) => s.replace(/^0+/, '').replace(/[^A-Z0-9]/gi, '').toUpperCase()
        const plantaMap: Record<string, string> = {}
        for (const p of (plantaData || [])) {
            if (p.numero_de_serie && p.planta) {
                plantaMap[normalizeSerial(String(p.numero_de_serie))] = String(p.planta).trim().toUpperCase()
            }
        }

        // 3. Process Reparados (Delivered in range)
        const reparadosEnRangoRaw = deduplicated.filter(r => {
            const fEntrega = r.fecha_entrega
            const tipo = String(r.tipo_de_reparacion || '').toUpperCase()
            const status = (r.estado || '').toString().toLowerCase()
            const defs = String(r.defectos_a_reparar || '').toUpperCase()
            const isTargetType = tipo.includes('RAPIDA') || tipo.includes('RÁPIDA') || tipo.includes('DESMANCH') || tipo.includes('BRILL') || 
                                 defs.includes('RAPIDA') || defs.includes('RÁPIDA') || defs.includes('DESMANCH') || defs.includes('BRILL')
            return isTargetType && fEntrega && status.includes('entrega') && dayjs(fEntrega).isBetween(dateRange.start, dateRange.end, 'day', '[]')
        })

        let countMS = 0
        let countFV = 0
        let countDesmanchadoMS = 0
        let countDesmanchadoFV = 0
        let countDesmanchado = 0
        let weightedTotal = 0
        const reparadosFormatted: any[] = []

        for (const r of reparadosEnRangoRaw) {
            const { desmanchado, brillado } = classifyDefecto(r.defectos_a_reparar, r.tipo_de_reparacion)
            let tipoCalculado = 'Otros'
            const serial = normalizeSerial(String(r.codigo_molde || ''))
            const plantaVal = plantaMap[serial] || ''
            const isMS = plantaVal.includes('MS')
            const isFV = plantaVal.includes('FV')

            if (desmanchado) {
                countDesmanchado++
                if (isFV) {
                    countDesmanchadoFV++
                    weightedTotal += 1 / 2
                    tipoCalculado = 'Desmanchado FV'
                } else {
                    countDesmanchadoMS++
                    weightedTotal += 1 / 3
                    tipoCalculado = 'Desmanchado MS'
                }
            } else if (brillado) {
                weightedTotal += 0.5
                tipoCalculado = 'Brillado'
            } else {
                if (isMS) {
                    countMS++
                    weightedTotal += 1
                    tipoCalculado = 'MS'
                } else if (isFV) {
                    countFV++
                    weightedTotal += 1
                    tipoCalculado = 'FV'
                } else {
                    weightedTotal += 1
                    tipoCalculado = 'S/C'
                }
            }

            reparadosFormatted.push({
                id: r.id,
                codigo: r.codigo_molde,
                titulo: r.titulo,
                tipo_reparacion: r.tipo_de_reparacion,
                tipo_calculado: tipoCalculado,
                fecha_entrada: r.fecha_entrada,
                fecha_esperada: r.fecha_esperada,
                fecha_entrega: r.fecha_entrega,
                defectos: r.defectos_a_reparar || ''
            })
        }

        const totalMoldesReparados = weightedTotal

        // 4. ESPERADOS — Se leen de BD_moldes (estado actual) para evitar registros fantasma
        // del histórico cuando un molde fue re-registrado con distinta fecha_esperada.
        const { data: bdEsperadosRaw } = await supabase
            .from('BD_moldes')
            .select('"CODIGO MOLDE", "Título", "FECHA ENTRADA", "FECHA ESPERADA", "FECHA ENTREGA", ESTADO, "Tipo de reparacion", "DEFECTOS A REPARAR", Responsable')
            .gte('"FECHA ESPERADA"', dateRange.start)
            .lte('"FECHA ESPERADA"', dateRange.end)
            .or('"Tipo de reparacion".ilike.%rapida%,"Tipo de reparacion".ilike.%rápida%,"Tipo de reparacion".ilike.%desmanch%,"Tipo de reparacion".ilike.%brill%,"DEFECTOS A REPARAR".ilike.%rapida%,"DEFECTOS A REPARAR".ilike.%rápida%,"DEFECTOS A REPARAR".ilike.%desmanch%,"DEFECTOS A REPARAR".ilike.%brill%')

        const esperadosRows: MoldIndicatorRow[] = (bdEsperadosRaw || []).map((r: any) => ({
            id: 0,
            serial: r['CODIGO MOLDE'] || '',
            nombre_articulo: r['Título'] || '',
            fecha_entrada: r['FECHA ENTRADA'] ?? null,
            fecha_esperada: r['FECHA ESPERADA'] ?? null,
            fecha_entrega: r['FECHA ENTREGA'] ?? null,
            estado: r['ESTADO'] || '',
            tipo_de_reparacion: r['Tipo de reparacion'] || '',
            tipo: '',
            defectos: r['DEFECTOS A REPARAR'] || '',
            responsable: r['Responsable'] || '',
        }))
        const moldesEsperados = esperadosRows.length

        // Conjunto de códigos comprometidos para cruzar con entregados
        const esperadosCodigos = new Set(esperadosRows.map(r => (r.serial || '').trim().toUpperCase()))

        // 5. ENTREGADOS — Del histórico, dentro del período, cruzados contra esperados actuales
        const entregadosRows = deduplicated.filter(r => {
            const status = (r.estado || '').toLowerCase()
            const isDestruido = status.includes('destruido')
            const isEntregado = status.includes('entrega')
            if (!isEntregado && !isDestruido) return false
            const fechaRef = r.fecha_entrega || (isDestruido ? r.fecha_esperada : null)
            if (!fechaRef) return false
            const codigoNorm = (r.codigo_molde || '').trim().toUpperCase()
            return esperadosCodigos.has(codigoNorm) && dayjs(fechaRef).isSameOrBefore(dayjs(dateRange.end), 'day')
        })
        const moldesEntregados = entregadosRows.length

        const productividad   = metaTotal > 0       ? totalMoldesReparados / metaTotal    : 0
        const nivelServicio   = moldesEsperados > 0  ? moldesEntregados / moldesEsperados  : 1
        const productividadHH = totalOperarios > 0   ? totalMoldesReparados / totalOperarios : 0

        return {
            totalMoldesReparados,
            countMS, countFV,
            countDesmanchadoMS, countDesmanchadoFV,
            countDesmanchado,
            moldesEsperados, moldesEntregados,
            metaTotal, metaPorPersona, totalOperarios, numDays,
            productividad, nivelServicio, productividadHH,
            reparados: reparadosFormatted,
            esperadosList: esperadosRows,
            entregadosList: entregadosRows.map(mapHistoricalRow)
        }
    },

    getDatesInRange,
}
