export type StatusValue =
  | ''
  | 'Pronto'
  | 'Separado'
  | 'Em produção 1'
  | 'Em produção 2'
  | 'Em produção 3'
  | 'Manual'
  | 'Editar'
  | 'Cancelado'
  | 'Aprovado'
  | 'Pré-aprovado'
  | 'Sem fotos'
  | 'Prévia'
  | 'Concluído'

export interface StatusOption {
  label: StatusValue
  color: string
  textColor?: string
}

export interface CellImage {
  /** url servida pelo backend (após upload) */
  url?: string
  /** blob local enquanto sobe (otimista) */
  blob?: Blob
  fileName: string
  /** epoch ms da última gravação no servidor — cache-buster da thumb */
  updatedAt?: number
}

export interface CellStyle {
  bg?: string
  comment?: string
}

export type CellValue = string | number | null

export interface RowFlags {
  /** pedido desapareceu do XLSX mais recente — manter linha mas sinalizar */
  disappeared?: boolean
  /** unidade seguinte do MESMO pedido: desenhada como filha (`↳`), sem repetir
   * pedido/cliente e sem contar como linha na numeração. */
  filha?: boolean
}

export interface SheetData {
  id: string
  name: string
  headers: string[]
  rows: CellValue[][]
  /** internal order key used by the backend, indexed by row */
  rowKeys?: string[]
  /** sheet name (date) of origin, indexed by row */
  rowDates?: string[]
  /** foto do anúncio/produto (Shopee), indexed by row */
  rowProductImages?: string[]
  /** keyed by `${rowIndex}:${colIndex}` */
  images: Record<string, CellImage>
  /** keyed by `${rowIndex}:${colIndex}` */
  cellStyles?: Record<string, CellStyle>
  /** keyed by `${rowIndex}` */
  rowFlags?: Record<number, RowFlags>
  /** column widths in px keyed by column index */
  columnWidths: Record<number, number>
}

export interface WorkbookData {
  id: string
  name: string
  importedAt: string
  sheetOrder: string[]
  sheets: Record<string, SheetData>
}
