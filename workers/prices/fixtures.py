# Catalogue/rupee pairs transcribed from rendered tables, independent of parser.
def group(prefix,suffixes,prices):
    return [(prefix+s,p*100) for s,p in zip(suffixes.split(),prices,strict=True)]


fixtures={
 ('ABB',0,120):(
 group('1SBE111111R','0120 0620 0111 0611 0102 0602',[5030,5030,5130,5130,5280,5280])+
 group('1SBE121111R','0120 0620 0111 0611 0102 0602',[5580,5580,5630,5630,5820,5820])+
 group('1SAE231111R','0140 0640 0104 0604 0122 0622 0131 0631 0113 0613',[5680]*2+[5890]*8)+
 group('1SAE341111R','0120 0620 0130 0630 0140 0640 0122 0622 0131 0631',[10050]*4+[10460]*2+[10630]*4)),
}
