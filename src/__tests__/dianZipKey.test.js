const { extractZipKey } = require('../services/dian/dianApiService');

const ok = '<s:Envelope><s:Body><SendTestSetAsyncResponse xmlns="http://wcf.dian.colombia"><SendTestSetAsyncResult xmlns:b="http://schemas.datacontract.org/2004/07/UploadDocumentResponse" xmlns:i="http://www.w3.org/2001/XMLSchema-instance"><b:ErrorMessageList xmlns:c="http://schemas.datacontract.org/2004/07/XmlParamsResponseTrackId"/><b:ZipKey>a1b2c3d4-0000-1111-2222-333344445555</b:ZipKey></SendTestSetAsyncResult></SendTestSetAsyncResponse></s:Body></s:Envelope>';

test('toma solo el texto de ZipKey, nunca el XML del Result', () => {
  expect(extractZipKey(ok)).toBe('a1b2c3d4-0000-1111-2222-333344445555');
});

test('sin ZipKey (rechazo al recibir) devuelve null', () => {
  const rej = ok.replace('<b:ZipKey>a1b2c3d4-0000-1111-2222-333344445555</b:ZipKey>', '<b:ZipKey i:nil="true"/>');
  expect(extractZipKey(rej)).toBeNull();
});
