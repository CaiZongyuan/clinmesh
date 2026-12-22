declare module 'dcmjs' {
  type Dataset = Record<string, unknown>
  interface Logger {
    disableAll(persist: boolean): void
  }
  const dcmjs: {
    log: Logger & { getLoggers(): Record<string, Logger> }
    data: {
      DicomMessage: { readFile(buffer: ArrayBuffer): { meta: Dataset; dict: Dataset } }
      DicomMetaDictionary: { naturalizeDataset(dataset: Dataset): Dataset }
    }
  }
  export default dcmjs
}
