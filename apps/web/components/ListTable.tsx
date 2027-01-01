import { pageWithin } from '../hooks/useUrlState';
import { useResultsStart } from '../hooks/useResultsStart';
import {
  DirectoryRows,
  DirectoryRow,
  DirectorySort,
  DirectoryToolbar,
  paginationStyles,
  useCompactDirectory,
} from './Directory';
import { ChangeEvent, MouseEvent } from 'react';
import { useRouter } from '../routing/useRouter';
import Image from './Image';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import Chip from '@mui/material/Chip';
import FormControl from '@mui/material/FormControl';
import IconButton from '@mui/material/IconButton';
import InputLabel from '@mui/material/InputLabel';
import LinearProgress from '@mui/material/LinearProgress';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TablePagination from '@mui/material/TablePagination';
import TableRow from '@mui/material/TableRow';
import TableSortLabel from '@mui/material/TableSortLabel';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import AddIcon from '@mui/icons-material/Add';
import CircularProgress from '@mui/material/CircularProgress';
import DeleteIcon from '@mui/icons-material/Delete';
import EditIcon from '@mui/icons-material/Edit';
import { visuallyHidden } from '@mui/utils';
import { Order } from '../context/types';
import { List, ListType } from '../types/List';
import { getDefaultListSortOrder, type ListSortableProperty } from '../utils/algolia/listSorting';
import { getListDiscoveryCount, getListOverflowIndicator } from '../utils/algolia/searchRecords';

interface HeadCell {
  id: keyof List | 'actions';
  label: string;
  width: string;
}

const headCells: readonly HeadCell[] = [
  { id: 'name', label: 'Name', width: '34%' },
  { id: 'count', label: 'Items', width: '14%' },
  { id: 'type', label: 'Type', width: '16%' },
  { id: 'images', label: 'Images', width: '20%' },
  { id: 'actions', label: 'Actions', width: '16%' },
];

interface ListTableProps {
  lists: List[];
  page: number;
  rowsPerPage: number;
  totalLists: number;
  sortOrder: Order;
  sortProperty: ListSortableProperty;
  searchValue: string;
  listTypeFilter: ListType | '';
  loading?: boolean;
  handlePageChange: (newPage: number) => void;
  handleChangeRowsPerPage: (event: ChangeEvent<HTMLInputElement>) => Promise<void>;
  handleSort: (property: ListSortableProperty, order: Order) => Promise<void>;
  onSearchChange: (value: string) => void;
  onFilterChange: (value: ListType | '') => void;
  onAddList: () => void;
  onEditList: (list: List) => void;
  onDeleteList: (list: List) => void;
  disableButtons?: boolean;
  listTypeOptions: Record<ListType, string>;
}

const ListTableHead = ({
  order,
  orderBy,
  onRequestSort,
}: {
  order: Order;
  orderBy: string;
  onRequestSort: (event: MouseEvent<HTMLElement>, property: ListSortableProperty) => void;
}) => {
  const createSortHandler = (property: ListSortableProperty) => (event: MouseEvent<HTMLElement>) => {
    onRequestSort(event, property);
  };

  return (
    <TableHead>
      <TableRow>
        {headCells.map((headCell) =>
          headCell.id === 'name' ? (
            <TableCell
              key={headCell.id}
              align="center"
              sortDirection={orderBy === headCell.id ? order : false}
              sx={{ width: headCell.width }}
            >
              <TableSortLabel
                active={orderBy === headCell.id}
                direction={orderBy === headCell.id ? order : 'asc'}
                hideSortIcon={false}
                onClick={createSortHandler(headCell.id)}
              >
                {headCell.label}
                {orderBy === headCell.id ? (
                  <Box component="span" sx={visuallyHidden}>
                    {order === 'desc' ? 'sorted descending' : 'sorted ascending'}
                  </Box>
                ) : null}
              </TableSortLabel>
            </TableCell>
          ) : (
            <TableCell key={headCell.id} align="center" sx={{ width: headCell.width }}>
              {headCell.label}
            </TableCell>
          )
        )}
      </TableRow>
    </TableHead>
  );
};

const ListTable = ({
  lists,
  page,
  rowsPerPage,
  totalLists,
  sortOrder,
  sortProperty,
  searchValue,
  listTypeFilter,
  loading = false,
  handlePageChange,
  handleChangeRowsPerPage,
  handleSort,
  onSearchChange,
  onFilterChange,
  onAddList,
  onEditList,
  onDeleteList,
  disableButtons = false,
  listTypeOptions,
}: ListTableProps) => {
  const router = useRouter();
  const { anchor, returnToStart } = useResultsStart();
  const compact = useCompactDirectory();
  const listActions = (list: List) => (
    <Box sx={{ '& .MuiIconButton-root': { width: 44, height: 44 } }}>
      {getListOverflowIndicator(list) ? (
        <Typography variant="caption" color="warning.main" sx={{ display: 'block', fontWeight: 600, mb: 0.5 }}>
          Delete blocked
        </Typography>
      ) : null}
      <Tooltip title="Edit List">
        <span>
          <IconButton
            aria-label={'Edit ' + list.name}
            disabled={disableButtons}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onEditList(list);
            }}
          >
            <EditIcon />
          </IconButton>
        </span>
      </Tooltip>
      <Tooltip title={getListOverflowIndicator(list) ? 'Delete blocked while overflow pages exist' : 'Delete List'}>
        <span>
          <IconButton
            aria-label={'Delete ' + list.name}
            disabled={disableButtons}
            color={getListOverflowIndicator(list) ? 'warning' : 'error'}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onDeleteList(list);
            }}
          >
            <DeleteIcon />
          </IconButton>
        </span>
      </Tooltip>
    </Box>
  );
  const showInitialLoadingState = loading && lists.length === 0;
  const showBackgroundLoadingState = loading && lists.length > 0;

  const handleRequestSort = async (_: MouseEvent<HTMLElement>, property: ListSortableProperty) => {
    const nextOrder =
      sortProperty === property ? (sortOrder === 'asc' ? 'desc' : 'asc') : getDefaultListSortOrder(property);
    await handleSort(property, nextOrder);
  };

  return (
    <Box width={1} display="flex" justifyContent="center">
      <Card {...anchor} aria-labelledby="tableTitle" sx={{ width: 1 }}>
        <DirectoryToolbar
          title="Lists"
          search={searchValue}
          onSearch={onSearchChange}
          actions={
            <Button variant="contained" startIcon={<AddIcon />} onClick={onAddList}>
              Add List
            </Button>
          }
          filters={
            <FormControl size="small" sx={{ order: { xs: 3, sm: 0 }, width: { xs: '100%', sm: 158 } }}>
              <InputLabel id="list-type-filter-label">Type</InputLabel>
              <Select
                labelId="list-type-filter-label"
                label="Type"
                value={listTypeFilter}
                onChange={(event) => onFilterChange(event.target.value as ListType | '')}
              >
                <MenuItem value="">All Types</MenuItem>
                {(Object.values(ListType) as Array<ListType>).map((listType) =>
                  listType !== ListType.LATEST ? (
                    <MenuItem key={listType} value={listType}>
                      {listTypeOptions[listType]}
                    </MenuItem>
                  ) : null
                )}
              </Select>
            </FormControl>
          }
        />
        <Box position="relative">
          {showBackgroundLoadingState ? (
            <LinearProgress
              sx={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                zIndex: 2,
                pointerEvents: 'none',
              }}
            />
          ) : null}
          {compact ? (
            <>
              <DirectorySort
                options={[{ id: 'name', label: 'Name' }]}
                field={sortProperty}
                order={sortOrder}
                onChange={handleSort}
              />
              <DirectoryRows
                loading={showInitialLoadingState}
                empty={searchValue || listTypeFilter ? 'No lists found matching the current filters' : 'No lists found'}
              >
                {lists.map((list) => (
                  <DirectoryRow
                    key={list.id}
                    title={list.name}
                    images={list.images}
                    subtitle={
                      <>
                        {listTypeOptions[list.type] || list.type} · {getListDiscoveryCount(list)}{' '}
                        {getListDiscoveryCount(list) === 1 ? 'item' : 'items'}
                        {getListOverflowIndicator(list) && ' · Overflow'}
                      </>
                    }
                    onOpen={() =>
                      router.push('/admin/lists/' + list.id + '?count=' + (getListDiscoveryCount(list) || 20))
                    }
                    actions={listActions(list)}
                  />
                ))}
              </DirectoryRows>
            </>
          ) : (
            <TableContainer>
              <Table sx={{ minWidth: 850, tableLayout: 'fixed' }} aria-labelledby="tableTitle" size="medium">
                <ListTableHead order={sortOrder} orderBy={sortProperty} onRequestSort={handleRequestSort} />
                <TableBody>
                  {showInitialLoadingState ? (
                    <TableRow>
                      <TableCell colSpan={5} align="center">
                        <Box display="flex" justifyContent="center" py={4}>
                          <CircularProgress />
                        </Box>
                      </TableCell>
                    </TableRow>
                  ) : lists.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5} align="center">
                        <Typography color="text.secondary" py={4}>
                          {searchValue || listTypeFilter
                            ? 'No lists found matching the current filters'
                            : 'No lists found'}
                        </Typography>
                      </TableCell>
                    </TableRow>
                  ) : (
                    lists.map((list) => (
                      <TableRow
                        hover
                        key={list.id}
                        onClick={() =>
                          router.push(`/admin/lists/${list.id}?count=${getListDiscoveryCount(list) || 20}`)
                        }
                        sx={{ cursor: 'pointer' }}
                      >
                        <TableCell
                          align="center"
                          sx={{
                            width: headCells[0].width,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <Box display="flex" justifyContent="center" alignItems="center" gap={1}>
                            <Typography
                              component="span"
                              sx={{
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {list.name}
                            </Typography>
                            {getListOverflowIndicator(list) ? (
                              <Chip label="Overflow" color="warning" size="small" variant="outlined" />
                            ) : null}
                          </Box>
                        </TableCell>
                        <TableCell align="center" sx={{ width: headCells[1].width }}>
                          {getListDiscoveryCount(list)}
                        </TableCell>
                        <TableCell
                          align="center"
                          sx={{
                            width: headCells[2].width,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {listTypeOptions[list.type] || list.type}
                        </TableCell>
                        <TableCell sx={{ width: headCells[3].width }}>
                          <Box display="flex" justifyContent="center" gap={1}>
                            {['square', 'wide', 'banner'].map((type, index) => {
                              const image = list.images?.find((candidate) => candidate.type === type);
                              return (
                                <Box
                                  key={image?.id || `${list.id}-${type}-${index}`}
                                  sx={{
                                    borderRadius: 1,
                                    overflow: 'hidden',
                                    position: 'relative',
                                    width: 44,
                                    height: 44,
                                    bgcolor: image?.averageColorHex || 'background.default',
                                    border: '1px solid',
                                    borderColor: 'divider',
                                  }}
                                >
                                  {image && (
                                    <Image
                                      src={image.downloadLink}
                                      image={image}
                                      alt={`Image of ${image.name}`}
                                      width={44}
                                      height={44}
                                      style={{ objectFit: 'contain' }}
                                    />
                                  )}
                                </Box>
                              );
                            })}
                          </Box>
                        </TableCell>
                        <TableCell align="center" sx={{ width: headCells[4].width }}>
                          {listActions(list)}
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </TableContainer>
          )}
        </Box>
        <TablePagination
          labelRowsPerPage="Rows"
          sx={paginationStyles}
          rowsPerPageOptions={[25, 50, 100]}
          component="div"
          count={totalLists}
          rowsPerPage={rowsPerPage}
          page={pageWithin(page, rowsPerPage, totalLists)}
          onPageChange={(_, newPage) => {
            handlePageChange(newPage);
            returnToStart();
          }}
          onRowsPerPageChange={(event: ChangeEvent<HTMLInputElement>) => {
            void handleChangeRowsPerPage(event);
            returnToStart();
          }}
        />
      </Card>
    </Box>
  );
};

export default ListTable;
